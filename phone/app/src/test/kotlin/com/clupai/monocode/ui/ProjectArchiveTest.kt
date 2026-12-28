package com.clupai.monocode.ui

import com.clupai.monocode.model.FakePhoneModel
import com.clupai.monocode.model.Screen
import org.junit.Assert.assertEquals
import org.junit.Test

class ProjectArchiveTest
{
    @Test
    fun `archiving from Projects keeps busy and offline rows and never opens a chat`()
    {
        val model = FakePhoneModel(Screen.Projects)
        val rows = model.feed.value.projects
        val busy = rows.first { it.project.name == "monocode" }
        val quiet = rows.first { it.project.name == "yap" }
        val offline = rows.first { it.offline }
        model.archiveProject(busy)
        assertEquals("A chat is still running in this project", model.notice.value)
        model.archiveProject(offline)
        assertEquals("Open Clupiler on ${offline.machine} to archive this project", model.notice.value)
        assertEquals(rows, model.feed.value.projects)
        model.archiveProject(quiet)
        model.archiveProject(quiet)
        assertEquals(rows - quiet, model.feed.value.projects)
        assertEquals(Screen.Projects, model.screen.value)
    }
}
