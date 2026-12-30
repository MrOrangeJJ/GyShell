import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { FileSkillStore } from './FileSkillStore'
import { resolveDefaultSkillScanRoots } from './scanRoots'

const assert = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message)
  }
}

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const withTempDir = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gyshell-skill-store-'))
  try {
    await fn(tempDir)
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

const exists = async (targetPath: string): Promise<boolean> =>
  fs
    .access(targetPath)
    .then(() => true)
    .catch(() => false)

const writeFlatSkill = async (root: string, fileName: string, name: string): Promise<void> => {
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(
    path.join(root, fileName),
    ['---', `name: ${name}`, `description: ${name} description`, '---', '', '# Instructions'].join('\n'),
    'utf8'
  )
}

const writeDirectorySkill = async (skillDir: string, name: string): Promise<void> => {
  await fs.mkdir(skillDir, { recursive: true })
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    ['---', `name: ${name}`, `description: ${name} description`, '---', '', '# Instructions'].join('\n'),
    'utf8'
  )
}

const linkDirectory = async (targetPath: string, linkPath: string): Promise<void> => {
  await fs.symlink(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

const run = async (): Promise<void> => {
  await runCase('default scan roots load only GyShell and ~/.agents skills', async () => {
    await withTempDir(async (tempDir) => {
      const primaryRoot = path.join(tempDir, 'gyshell-data', 'skills')
      const homeDir = path.join(tempDir, 'home')
      const agentsRoot = path.join(homeDir, '.agents', 'skills')
      const excludedRoots = [
        path.join(homeDir, '.claude', 'skills'),
        path.join(homeDir, '.codex', 'skills'),
        path.join(homeDir, '.config', 'agents', 'skills'),
        path.join(tempDir, 'app-data', 'agents', 'skills'),
        path.join(tempDir, 'codex-home', 'skills')
      ]

      await writeFlatSkill(primaryRoot, 'gyshell.md', 'gyshell-only')
      await writeFlatSkill(agentsRoot, 'agents.md', 'agents-only')
      for (const [index, root] of excludedRoots.entries()) {
        await writeFlatSkill(root, `excluded-${index}.md`, `excluded-${index}`)
      }

      const previousAppData = process.env.APPDATA
      const previousCodexHome = process.env.CODEX_HOME
      process.env.APPDATA = path.join(tempDir, 'app-data')
      process.env.CODEX_HOME = path.join(tempDir, 'codex-home')

      try {
        const scanRoots = resolveDefaultSkillScanRoots({ primaryRoot, homeDir })
        assertEqual(scanRoots.length, 2, 'default scan root count should be limited to two')
        assertEqual(scanRoots[0], path.resolve(primaryRoot), 'primary root should have highest priority')
        assertEqual(scanRoots[1], path.resolve(agentsRoot), '~/.agents/skills should be the only external root')

        const store = new FileSkillStore({
          getPrimaryRoot: () => primaryRoot,
          getScanRoots: () => scanRoots
        })
        const skills = await store.reload()

        assertEqual(skills.length, 2, 'only skills from the two supported roots should load')
        assertEqual(
          skills.map((skill) => skill.name).join(','),
          'agents-only,gyshell-only',
          'skills from excluded compatibility roots must not load'
        )
      } finally {
        if (previousAppData === undefined) delete process.env.APPDATA
        else process.env.APPDATA = previousAppData
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = previousCodexHome
      }
    })
  })

  await runCase('reload creates only the primary skill directory and skips a missing external root', async () => {
    await withTempDir(async (tempDir) => {
      const primaryRoot = path.join(tempDir, 'gyshell-data', 'skills')
      const missingAgentsRoot = path.join(tempDir, 'home', '.agents', 'skills')

      const store = new FileSkillStore({
        getPrimaryRoot: () => primaryRoot,
        getScanRoots: () => [primaryRoot, missingAgentsRoot]
      })

      const skills = await store.reload()

      assertEqual(skills.length, 0, 'reload should not synthesize skills for empty roots')
      assert(await exists(primaryRoot), 'reload should create the primary skills root')
      assert(!(await exists(missingAgentsRoot)), 'reload must not create missing agents compatibility roots')
    })
  })

  await runCase('reload follows chained directory links while preserving the installed skill path', async () => {
    await withTempDir(async (tempDir) => {
      const primaryRoot = path.join(tempDir, 'gyshell-data', 'skills')
      const agentsRoot = path.join(tempDir, 'home', '.agents', 'skills')
      const versionedSkillDir = path.join(tempDir, 'ego', 'versions', '1.2.3', 'ego-browser')
      const stableSkillLink = path.join(tempDir, 'ego', 'ego-skills')
      const installedSkillLink = path.join(agentsRoot, 'ego-browser')

      await writeDirectorySkill(versionedSkillDir, 'ego-browser')
      await fs.mkdir(path.join(versionedSkillDir, 'references'), { recursive: true })
      await fs.writeFile(path.join(versionedSkillDir, 'references', 'install.md'), '# Install', 'utf8')
      await fs.mkdir(path.dirname(stableSkillLink), { recursive: true })
      await linkDirectory(versionedSkillDir, stableSkillLink)
      await fs.mkdir(agentsRoot, { recursive: true })
      await linkDirectory(stableSkillLink, installedSkillLink)

      const store = new FileSkillStore({
        getPrimaryRoot: () => primaryRoot,
        getScanRoots: () => [primaryRoot, agentsRoot]
      })
      const skills = await store.reload()

      assertEqual(skills.length, 1, 'the linked skill directory should load')
      assertEqual(skills[0]?.name, 'ego-browser', 'the linked skill name should come from SKILL.md')
      assertEqual(skills[0]?.baseDir, installedSkillLink, 'skill metadata should preserve the installed link path')
      assertEqual(
        skills[0]?.filePath,
        path.join(installedSkillLink, 'SKILL.md'),
        'the linked SKILL.md path should remain stable across target updates'
      )
      assertEqual(
        skills[0]?.supportingFiles?.join(','),
        path.join('references', 'install.md'),
        'supporting files should be discovered through the directory link'
      )

      const loaded = await store.readSkillContentByName('ego-browser')
      assert(loaded.content.includes('# Instructions'), 'linked skill content should be readable')
      assert(loaded.content.includes('references'), 'linked supporting files should be included in loaded content')
    })
  })

  await runCase('reload skips broken directory links and other invalid links', async () => {
    await withTempDir(async (tempDir) => {
      const primaryRoot = path.join(tempDir, 'gyshell-data', 'skills')
      const agentsRoot = path.join(tempDir, 'home', '.agents', 'skills')
      const removedTarget = path.join(tempDir, 'removed-skill')
      const fileTarget = path.join(tempDir, 'not-a-skill-directory.md')

      await fs.mkdir(agentsRoot, { recursive: true })
      await fs.mkdir(removedTarget, { recursive: true })
      await linkDirectory(removedTarget, path.join(agentsRoot, 'broken-skill'))
      await fs.rm(removedTarget, { recursive: true })
      await fs.writeFile(fileTarget, '# Not a directory skill', 'utf8')
      if (process.platform !== 'win32') {
        await fs.symlink(fileTarget, path.join(agentsRoot, 'file-link.md'))
        const cyclicLink = path.join(agentsRoot, 'cyclic-skill')
        await fs.symlink(cyclicLink, cyclicLink)
      }

      const store = new FileSkillStore({
        getPrimaryRoot: () => primaryRoot,
        getScanRoots: () => [primaryRoot, agentsRoot]
      })
      const skills = await store.reload()

      assertEqual(skills.length, 0, 'invalid links should not be treated as skills')
    })
  })

  await runCase('descriptions over several lines are read whole, with every block sign', async () => {
    await withTempDir(async (tempDir) => {
      for (const [index, sign] of ['>', '|', '>-', '|-', '>+', '|+'].entries()) {
        await fs.writeFile(
          path.join(tempDir, `folded-${index}.md`),
          ['---', `name: folded-${index}`, `description: ${sign}`, '  First line', '  second line', 'metadata:', '  version: "1.0"', '---', ''].join('\n'),
          'utf8'
        )
      }
      const store = new FileSkillStore({ getPrimaryRoot: () => tempDir, getScanRoots: () => [tempDir] })
      const skills = await store.reload()
      assertEqual(skills.length, 6, 'every one is a skill')
      for (const skill of skills) {
        assertEqual(skill.description, 'First line\nsecond line', skill.name)
      }
    })
  })

  await runCase('createSkillFromTemplate still creates the primary skill directory', async () => {
    await withTempDir(async (tempDir) => {
      const primaryRoot = path.join(tempDir, 'gyshell-data', 'skills')
      const store = new FileSkillStore({
        getPrimaryRoot: () => primaryRoot,
        getScanRoots: () => [primaryRoot]
      })

      const created = await store.createSkillFromTemplate()

      assert(await exists(primaryRoot), 'createSkillFromTemplate should create the primary skills root')
      assertEqual(created.filePath, path.join(primaryRoot, created.fileName), 'created skill should live in the primary root')
      assertEqual(created.baseDir, primaryRoot, 'created skill metadata should point to the primary root')
    })
  })
}

void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
