# Synthetic media

## Preview audio fixture

`tone-660hz.mp3` is a generated 660 Hz sine wave, one second, mono 48 kHz.
It contains no recorded or third-party material and is dedicated to CC0-1.0.
It is checked in so the CPU media gate only requires an MP3 decoder, not a
particular optional MP3 encoder in the deployment image.

Generation command (FFmpeg with libmp3lame):

```sh
ffmpeg -v error -nostdin -f lavfi \
  -i sine=frequency=660:sample_rate=48000:duration=1 \
  -map_metadata -1 -c:a libmp3lame -b:a 32k -ac 1 -threads 1 \
  -write_xing 0 -id3v2_version 0 -write_id3v1 0 tone-660hz.mp3
```

## Cloud timeline filler

`black-silence.mp4` is 12 seconds of generated black video (640×360,
24 fps, H.264) with silent stereo AAC at 48 kHz. The worker verifies SHA-256
`4705f11d76325f6c2f9f29ce3b120947bb8b62a0f19d757e86b99124daf60354`
before use. Longer sources reuse the encoded video and regenerate silence.
Only the offline authoring command requires libx264. Build and encoder versions
can change the resulting bytes.

```sh
ffmpeg -v error -f lavfi -i color=c=black:s=640x360:r=24:d=12 \
  -f lavfi -i anullsrc=r=48000:cl=stereo:d=12 -c:v libx264 \
  -pix_fmt yuv420p -crf 12 -g 24 -bf 0 -colorspace bt709 \
  -c:a aac -b:a 192k -movflags +faststart black-silence.mp4
```
