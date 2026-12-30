import MonoCore

enum DisplayNames {
    nonisolated static func sessionTitle(_ title: String, harness: String, agents: [HostAgent] = []) -> String
    {
        ModelDisplayKt.sessionDisplayTitle(title: title, harness: harness, agents: agents)
    }

    static func modelName(model: any PhoneModel, projectId: String, harness: String, modelId: String?) -> String
    {
        model.modelDisplayName(projectId: projectId, harness: harness, modelId: modelId)
    }

    static func agent(_ harness: String, agents: [HostAgent] = []) -> String
    {
        NewSessionKt.agentName(harness: harness, agents: agents)
    }
}
