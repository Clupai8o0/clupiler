package com.clupai.monocode.ui

import com.clupai.monocode.core.MAX_FILE_BYTES
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import org.junit.Assert.*
import org.junit.Test

class PhoneFilesTest {
    @Test fun onlySmallPngScreenshotsKeepTheirFormat()
    {
        val limit = 4L * 1024 * 1024
        assertTrue(keepPng("image/png", limit))
        assertFalse(keepPng("image/png", limit + 1))
        assertFalse(keepPng("image/heic", 400))
        assertFalse(keepPng("image/jpeg", 400))
    }

    @Test fun photoDimensionsFitInBothOrientationsWithoutUpscaling()
    {
        assertEquals(2000 to 1500, photoSize(4000, 3000))
        assertEquals(1500 to 2000, photoSize(3000, 4000))
        assertEquals(390 to 844, photoSize(390, 844))
        assertEquals(1 to 2000, photoSize(1, 5000))
    }

    @Test fun documentsPassThroughUnchanged()
    {
        val bytes = ByteArray(193_000) { it.toByte() }
        val output = ByteArrayOutputStream()
        copyDocument(ByteArrayInputStream(bytes), output)
        assertArrayEquals(bytes, output.toByteArray())
    }

    @Test fun unknownLengthInputStopsAtTheLimit()
    {
        var total = 0
        val input = object : InputStream() {
            override fun read(): Int = error("Read in chunks")
            override fun read(bytes: ByteArray, off: Int, len: Int): Int {
                require(len <= 65536)
                total += len
                return len
            }
        }
        assertThrows(IllegalArgumentException::class.java) { copyDocument(input, OutputStream.nullOutputStream()) }
        assertEquals(MAX_FILE_BYTES + 65536, total)
    }
}
