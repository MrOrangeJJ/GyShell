export function markEphemeral<T extends any>(msg: T): T {
  ;(msg as any).additional_kwargs = {
    ...((msg as any).additional_kwargs || {}),
    _gyshellEphemeral: true
  }
  return msg
}

export function isEphemeral(msg: any): boolean {
  return !!msg?.additional_kwargs?._gyshellEphemeral
}
