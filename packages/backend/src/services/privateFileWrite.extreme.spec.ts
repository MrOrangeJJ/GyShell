import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writePrivateFileAtomic, writePrivateFileAtomicSync } from "./privateFileWrite";

// Owner-only, atomic, link-safe writes of chat history files: whatever sits at the target is replaced and never
// written through, the result is 0600, a failure leaves the target and its directory as they were.

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-private-write-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;
const freshDir = (): string => {
  counter += 1;
  const dir = path.join(tempRoot, `case-${counter}`);
  fs.mkdirSync(dir);
  return dir;
};

type Writer = (filePath: string, data: string | Uint8Array) => Promise<void>;
const WRITERS: Array<[string, Writer]> = [
  ["async", (filePath, data) => writePrivateFileAtomic(filePath, data)],
  ["sync", async (filePath, data) => writePrivateFileAtomicSync(filePath, data)],
];

const modeOf = (filePath: string): number => fs.statSync(filePath).mode & 0o777;
const entries = (dir: string): string[] => fs.readdirSync(dir).sort();
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const posix = process.platform !== "win32";

const run = async (): Promise<void> => {
  for (const [label, write] of WRITERS) {
    await runCase(`${label}: a new file holds the content and is owner-only, whatever the umask`, async () => {
      const dir = freshDir();
      const target = path.join(dir, "export.json");
      const previous = process.umask(0);
      try {
        await write(target, "content é");
      } finally {
        process.umask(previous);
      }
      assert.equal(fs.readFileSync(target, "utf8"), "content é");
      if (posix) assert.equal(modeOf(target), 0o600);
      assert.deepEqual(entries(dir), ["export.json"], "no temporary file is left");
      await write(path.join(dir, "bytes.bin"), new Uint8Array([0, 1, 255]));
      assert.deepEqual(Array.from(fs.readFileSync(path.join(dir, "bytes.bin"))), [0, 1, 255]);
    });

    await runCase(`${label}: an existing wider-mode file is replaced by a new owner-only one`, async () => {
      const dir = freshDir();
      const target = path.join(dir, "export.md");
      fs.writeFileSync(target, "OLD CONTENT THAT IS LONGER THAN THE NEW ONE");
      fs.chmodSync(target, 0o666);
      const before = fs.statSync(target).ino;
      await write(target, "new");
      assert.equal(fs.readFileSync(target, "utf8"), "new");
      if (posix) {
        assert.equal(modeOf(target), 0o600);
        assert.notEqual(fs.statSync(target).ino, before, "a new file took the name");
      }
      assert.deepEqual(entries(dir), ["export.md"]);
    });

    if (posix) {
      await runCase(`${label}: a symlink at the target is replaced and the file it points to is left alone`, async () => {
        const dir = freshDir();
        const outside = path.join(freshDir(), "outside.txt");
        fs.writeFileSync(outside, "OUTSIDE-ORIGINAL");
        fs.chmodSync(outside, 0o644);
        const target = path.join(dir, "export.md");
        fs.symlinkSync(outside, target);
        await write(target, "MANAGED-CONTENT");
        assert.equal(fs.readFileSync(outside, "utf8"), "OUTSIDE-ORIGINAL");
        assert.equal(modeOf(outside), 0o644);
        const stat = fs.lstatSync(target);
        assert.ok(stat.isFile() && !stat.isSymbolicLink(), "the target is now a regular file");
        assert.equal(fs.readFileSync(target, "utf8"), "MANAGED-CONTENT");
        assert.equal(modeOf(target), 0o600);

        const dangling = path.join(dir, "dangling.md");
        const nowhere = path.join(dir, "nowhere", "file.md");
        fs.symlinkSync(nowhere, dangling);
        await write(dangling, "x");
        assert.equal(fs.existsSync(nowhere), false, "a dangling link creates nothing where it points");
        assert.ok(fs.lstatSync(dangling).isFile());
        assert.deepEqual(entries(dir), ["dangling.md", "export.md"]);
      });

      await runCase(`${label}: a hard link at the target is replaced; the other name keeps its content`, async () => {
        const dir = freshDir();
        const other = path.join(dir, "other.txt");
        fs.writeFileSync(other, "OTHER");
        const target = path.join(dir, "export.md");
        fs.linkSync(other, target);
        await write(target, "NEW");
        assert.equal(fs.readFileSync(other, "utf8"), "OTHER");
        assert.equal(fs.readFileSync(target, "utf8"), "NEW");
      });
    }

    await runCase(`${label}: a directory at the target fails the write and changes nothing`, async () => {
      const dir = freshDir();
      const target = path.join(dir, "export.md");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "inside.txt"), "INSIDE");
      await assert.rejects(write(target, "x"));
      assert.equal(fs.readFileSync(path.join(target, "inside.txt"), "utf8"), "INSIDE");
      assert.deepEqual(entries(dir), ["export.md"], "the temporary file is removed");
    });

    if (posix && !isRoot) {
      await runCase(`${label}: a directory that takes no new files fails the write and keeps the old file`, async () => {
        const dir = freshDir();
        const target = path.join(dir, "export.md");
        fs.writeFileSync(target, "KEPT");
        fs.chmodSync(dir, 0o500);
        try {
          await assert.rejects(write(target, "x"), (error: any) => error?.code === "EACCES");
        } finally {
          fs.chmodSync(dir, 0o700);
        }
        assert.equal(fs.readFileSync(target, "utf8"), "KEPT");
        assert.deepEqual(entries(dir), ["export.md"]);
      });
    }

    if (posix) {
      await runCase(`${label}: a link planted at the temporary name fails the write; nothing is written through it`, async () => {
        const dir = freshDir();
        const outside = path.join(freshDir(), "outside.txt");
        fs.writeFileSync(outside, "OUTSIDE-ORIGINAL");
        const target = path.join(dir, "export.md");
        const fixed = Buffer.from("0123456789abcdef", "hex");
        const planted = path.join(dir, `.export.md.${fixed.toString("hex")}.tmp`);
        fs.symlinkSync(outside, planted);
        const randomBytes = crypto.randomBytes;
        (crypto as any).randomBytes = () => Buffer.from(fixed);
        try {
          await assert.rejects(write(target, "x"), (error: any) => error?.code === "EEXIST");
        } finally {
          (crypto as any).randomBytes = randomBytes;
        }
        assert.equal(fs.readFileSync(outside, "utf8"), "OUTSIDE-ORIGINAL");
        assert.ok(fs.lstatSync(planted).isSymbolicLink(), "the planted link is not removed or replaced");
        assert.equal(fs.existsSync(target), false);
      });
    }

    await runCase(`${label}: concurrent writes leave one complete content and no temporary file`, async () => {
      const dir = freshDir();
      const target = path.join(dir, "export.json");
      const contents = Array.from({ length: 12 }, (_, index) => String(index).repeat(20000 + index));
      await Promise.all(contents.map((content) => write(target, content)));
      assert.ok(contents.includes(fs.readFileSync(target, "utf8")), "the file holds exactly one writer's content");
      assert.deepEqual(entries(dir), ["export.json"]);
    });
  }
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
