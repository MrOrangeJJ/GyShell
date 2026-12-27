export interface FileAttributes {
  mode: number
  uid: number
  gid: number
}

interface FileAttributeAccess {
  /** Of what a link leads to. */
  read(path: string): Promise<FileAttributes>
  chown(path: string, uid: number, gid: number): Promise<void>
  chmod(path: string, mode: number): Promise<void>
}

/**
 * Gives a new file owner, group and mode of the file it is about to replace, as far as this account may. Never does it
 * become readable for anybody who could not read the old one: rights of a group it does not get are left out.
 */
export const takeOverFileAttributes = async (
  access: FileAttributeAccess,
  from: string,
  to: string
): Promise<void> => {
  const [wanted, own] = [await access.read(from), await access.read(to)]
  const change = (uid: number, gid: number): Promise<boolean> =>
    access.chown(to, uid, gid).then(
      () => true,
      () => false
    )
  const isSame = own.uid === wanted.uid && own.gid === wanted.gid
  const keepsBoth = isSame || (await change(wanted.uid, wanted.gid))
  const keepsGroup =
    keepsBoth || own.gid === wanted.gid || (await change(own.uid, wanted.gid))
  // Last: a change of the owner takes the setuid bit away.
  await access.chmod(to, wanted.mode & (keepsBoth ? 0o7777 : keepsGroup ? 0o777 : 0o707))
}
