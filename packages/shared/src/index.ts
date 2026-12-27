export interface GyBackendEndpoint {
  host: string
  port: number
}

export interface GyBackendNodeInfo {
  id: string
  name: string
  endpoint: GyBackendEndpoint
}

export interface GyBackendConnectionConfig {
  id: string
  name: string
  protocol: 'gybackend'
  endpoint: GyBackendEndpoint
  token?: string
}

export * from './terminalConnections'
export * from './sshServerIdentity'
export * from './panelTabs'
export * from './theme/terminalColorSchemes'
export * from './theme/builtInSchemes'
export * from './theme/themes'
export * from './modelRequestParameters'
export * from './modelEndpoints'
export * from './modelReasoning'
export * from './modelRoles'
export * from './modelProfiles'
export * from './modelApiKey'
export * from './modelSettingsChange'
export * from './commandOutput'
export * from './gatewayContract'
export * from './terminalKeys'
export * from './opaqueIdentifiers'
export * from './passChatMentions'
export * from './chatGeometry'
export * from './chatSearch'
export * from './chatMentions'
export * from './chatCites'
export * from './cutText'
export * from './hiddenCharacters'
export * from './terminalInput'
export * from './fileMentionPath'
export * from './chatSessionActivity'
export * from './chatSessionTitle'
export * from './chatLinks'
export * from './chatFileTarget'
export * from './fileOpenLimits'
export * from './terminalActivity'
export * from './terminalSessionBoundary'
export * from './terminalConnectionStatus'
