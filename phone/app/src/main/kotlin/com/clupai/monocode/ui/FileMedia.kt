package com.clupai.monocode.ui

import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.clupai.monocode.model.FileAsset
import java.io.File

@Composable
internal fun FileMedia(asset: FileAsset)
{
    var failed by remember { mutableStateOf(false) }
    if (failed) {
        PageNote("This file can't be played here")
        return
    }
    val context = LocalContext.current
    val controls = remember(context) { MediaController(context) }
    var video by remember { mutableStateOf<VideoView?>(null) }
    var ready by remember { mutableStateOf(false) }
    var active by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        active = true
        if (ready) {
            controls.show(0)
        }
        onPauseOrDispose {
            active = false
            video?.pause()
            controls.hide()
        }
    }
    Box(Modifier.fillMaxSize().testTag("file-media"), contentAlignment = Alignment.Center) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { owner ->
                VideoView(owner).apply {
                    video = this
                    setMediaController(controls)
                    setOnPreparedListener {
                        ready = true
                        if (active && isAttachedToWindow) {
                            controls.show(0)
                        }
                    }
                    setOnErrorListener { _, _, _ ->
                        failed = true
                        true
                    }
                    setVideoURI(Uri.fromFile(File(asset.path)))
                }
            },
            onRelease = {
                controls.hide()
                it.stopPlayback()
                video = null
            },
        )
        if (!ready) {
            FileProgress()
        }
    }
}
