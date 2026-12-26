import { modelImageInputSupport, type ModelImageInputSource } from '@gyshell/shared'
import { resolveBuiltInToolCapabilityName } from '../tool_capabilities'
import { BUILTIN_TOOL_INFO } from '../builtInToolMetadata'

/**
 * read_file image support of the models a profile binds: images are offered only when no bound model refuses them
 * (modelImageInputSupport: each model's images switch; a model without one does not restrict).
 */
export function computeReadFileSupportForModels(models: readonly ModelImageInputSource[]): { image: boolean } {
  return { image: models.every((model) => modelImageInputSupport(model) !== false) }
}

export function getEnabledBuiltInTools(allTools: any[], enabledMap: Record<string, boolean>) {
  return allTools.filter((tool: any) => {
    const name = tool?.function?.name ?? tool?.name
    if (!name) return false
    return isBuiltInToolEnabled(name, enabledMap)
  })
}

export function isBuiltInToolEnabled(
  toolName: string,
  enabledMap: Record<string, boolean>
): boolean {
  const capabilityName = resolveBuiltInToolCapabilityName(toolName)
  const configured = enabledMap[capabilityName]
  if (typeof configured === 'boolean') {
    return configured
  }
  const definition = BUILTIN_TOOL_INFO.find(
    (tool) => tool.name === capabilityName
  )
  return definition?.defaultEnabled ?? true
}
