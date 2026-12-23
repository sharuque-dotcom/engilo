# Engilo automation (GitHub Actions)

Free, token-free production and publishing for the EngiloMalayalam Shorts. The full flow, `auto.json` and the
secrets list are in the pipeline repo: `content/malayalam/AUTOMATION.md`.

| Workflow | When | What |
|---|---|---|
| Produce Short (`produce.yml`) | an episode folder is pushed in youtube-animation | ElevenLabs voice, backdrops, full render, cover, video to this repo, queue row, review issue |
| Approve Short (`approve.yml`) | the owner comments "approve" on a review issue | next free 6 pm Dubai slot, then schedules it |
| Publish Shorts (`publish.yml`) | 09:00, 14:00 and 18:30 Dubai | upload APPROVED rows private with publish_at, set covers, confirm today's Short is live |
| Remove uploaded videos (`cleanup.yml`) | after every Publish run | deletes a video's mp4 from main, or from its release, once YouTube has it (public or scheduled) |

Scripts: `produce.mjs`, `voice.mjs`, `approve.mjs`, `publish.mjs`, `cleanup.mjs`, `youtube.mjs` (Zapier MCP or YouTube Data API), `lib.mjs`.
