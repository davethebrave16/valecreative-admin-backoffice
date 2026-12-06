# Social media assets — technical rules

Reference for the `upload_social_assets` tool. Source: the ValeCreative social playbook (project doc `valecreative-social-playbook.md`), summarized on 2026-12-06. The full editorial rules (schedule, captions, hashtags, Pinterest, UTM) stay in that playbook.

## Why Storage

Metricool accepts media only from public URLs. Files go to Firebase Storage `social/<YYYY-MM>/`; when a post is created, Metricool copies the file to its own servers (`static.metricool.com`). After that copy the file in Storage is no longer needed.

## File specs

| Format | Spec |
|---|---|
| Vertical artwork | Canvas 1080 × 1350 (4:5), whole artwork centered, paper-colour margin `#ECE5DB` |
| Horizontal artwork | 1440 px wide, original proportions (do not crop to 4:5 if it cuts important parts) |
| Reel | 1080 × 1920, MP4 H.264, AAC audio, constant 30 fps, under 90 seconds, colour **SDR BT.709, never HDR** |
| File names | Numbered in calendar order (`01-…`, `02-…`) |

Avoid the site's `.webp` images: Instagram and Pinterest may refuse them. Use original JPGs.

## HDR videos (refusal `VIDEO_HDR`)

Meta refuses videos tagged as HDR: Instagram fails with "Fatal", Facebook with an unknown processing error (real case: the watercolour reel of 23/11/2026).

Typical cause: iPhone videos, or edits built from iPhone clips, encoded at 8 bit (`yuv420p`) but still carrying HDR metadata (`color_transfer` = `arib-std-b67` HLG or `smpte2084` PQ, or `color_primaries` = `bt2020`). The pixels are already SDR: **fix only the tag, do not convert the colours**. An HDR→SDR conversion (colorspace/tonemap) changes the tints (verified 28/11/2026: frames turned pink).

Fix used:

```
ffmpeg -i in.mp4 -vf "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p" -c:v libx264 -profile:v high -crf 19 -r 30 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -c:a aac -b:a 128k -ar 48000 -movflags +faststart out.mp4
```

Then compare a few frames with the original. To avoid the problem at the source: on iPhone turn off "HDR Video" (Settings › Camera › Record Video) before filming.

## Cleanup

No delete tool exists. Once Metricool has copied the files (check that every post using them is created and its media points to `static.metricool.com`), delete them with the orphan cleanup of the scripts repo, dry run first:

```
cd ~/Workspace/valecreative/valecreative-firebase-set-scripts
.venv/bin/python normalize_data.py cleanup-old-files --orphans          # dry run: lists what would be deleted
.venv/bin/python normalize_data.py cleanup-old-files --orphans --apply  # delete
```

The script treats every unreferenced file as an orphan, so it always lists `social/` files: before `--apply`, make sure no scheduled post still needs them.
