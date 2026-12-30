package com.clupai.monocode.model

import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.SessionSummary

/** Android project rows can be older than every chat in the feed. Use the same machine's live rights. */
fun PhoneModel.projectChat(project: FeedProject, summary: SessionSummary): FeedChat
{
    val row = ChatRow(
        summary.id, summary.projectId, summary.title, summary.harness, summary.model, summary.status,
        summary.revision, summary.runId, summary.updatedAt, summary.pinned, summary.needsInput, summary.draft,
        summary.runtimeMode, line = summary.line, background = summary.background,
    )
    return FeedChat(project.machineId, project.machine, project.project, row, finished = false,
        offline = project.offline, answering = false,
        canChange = this is FakePhoneModel || this is RealPhoneModel && canChange(project.machineId),
        agents = project.agents)
}
