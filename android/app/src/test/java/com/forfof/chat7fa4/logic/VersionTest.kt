package com.forfof.chat7fa4.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 纯 JVM 单测：版本比较/更新清单解析（不依赖 Android framework）。 */
class VersionTest {

    @Test
    fun numericSegmentsCompare() {
        assertTrue(Version.compare("4.0.3", "4.0.2") > 0)
        assertTrue(Version.compare("4.0.2", "4.0.3") < 0)
        assertEquals(0, Version.compare("4.0.3", "4.0.3"))
        assertTrue(Version.compare("4.10.0", "4.9.9") > 0)
    }

    @Test
    fun vPrefixAndMissingSegments() {
        assertEquals(0, Version.compare("v4.0.3", "4.0.3"))
        assertEquals(0, Version.compare("4.0", "4.0.0"))
        assertTrue(Version.compare("4.1", "4.0.9") > 0)
    }

    @Test
    fun prereleaseLowerThanRelease() {
        assertTrue(Version.compare("4.0.3-beta.2", "4.0.3") < 0)
        assertTrue(Version.compare("4.0.3", "4.0.3-beta.2") > 0)
        assertTrue(Version.compare("4.0.3-beta.2", "4.0.3-beta.1") > 0)
    }

    @Test
    fun isNewer() {
        assertTrue(Version.isNewer("4.0.4", "4.0.3"))
        assertFalse(Version.isNewer("4.0.3", "4.0.3"))
        assertFalse(Version.isNewer("4.0.2", "4.0.3"))
    }

    @Test
    fun fromTag() {
        assertEquals("4.0.3", Version.fromTag("v4.0.3"))
        assertEquals("4.0.3", Version.fromTag("4.0.3"))
    }

    @Test
    fun githubReleasesManifest() {
        val json = """
            {
              "tag_name": "v4.0.4",
              "body": "fix",
              "assets": [
                {"name": "notes.txt", "browser_download_url": "https://x/notes.txt"},
                {"name": "7fa4-chat-4.0.4.apk", "browser_download_url": "https://x/a.apk"}
              ]
            }
        """.trimIndent()
        val info = UpdateManifest.parse(json)!!
        assertEquals("4.0.4", info.version)
        assertEquals("https://x/a.apk", info.downloadUrl)
        assertEquals("fix", info.notes)
    }

    @Test
    fun selfHostedLatestJsonManifest() {
        val json = """{"version":"4.0.5","url":"https://git.example/latest.apk","notesUrl":"https://git.example/notes"}"""
        val info = UpdateManifest.parse(json)!!
        assertEquals("4.0.5", info.version)
        assertEquals("https://git.example/latest.apk", info.downloadUrl)
        assertEquals("https://git.example/notes", info.notes)
    }

    @Test
    fun invalidManifestReturnsNull() {
        assertEquals(null, UpdateManifest.parse("{}"))
        assertEquals(null, UpdateManifest.parse("not-json"))
        assertEquals(null, UpdateManifest.parse("""{"tag_name":"v4.0.4","assets":[]}"""))
    }
}
