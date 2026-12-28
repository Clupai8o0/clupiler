package com.clupai.monocode.model

const val SHOW_ME = "I'm on my phone. Show me what you made so I can open it here: a screenshot, a file or a single-file page. Save it in this project's folder and link it in your reply."

fun askForSite(url: String) = "I'm on my phone, so I can't open $url. Show me that page here: send a screenshot, or save a single-file copy in this project's folder and link it in your reply."

fun askForFile(path: String) = "I'm on my phone and can't open `$path`. Send me a version I can open here, like a picture, a PDF or a single-file page. Save it in this project's folder and link it in your reply."
