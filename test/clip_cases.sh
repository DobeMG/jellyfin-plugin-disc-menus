#!/bin/sh
# Runs the plugin's clip conversion on awkward menu clips. Runs inside a Jellyfin container.
F=/usr/lib/jellyfin-ffmpeg; cd /tmp
g() { n=$1; shift; $F/ffmpeg -v error -y "$@" -f vob $n.vob; }
I="-c:v mpeg2video -flags +ildct+ilme -top 1 -b:v 5M"
BG="color=0x802020:s=720x480:r=30000/1001"
g still_prog  -f lavfi -i $BG -frames:v 1 -c:v mpeg2video
g still_int   -f lavfi -i $BG,setfield=tff -frames:v 1 $I
g still_int_music -f lavfi -i $BG,setfield=tff:d=0.033 -f lavfi -i sine=d=20:r=48000 -frames:v 1 $I -c:a ac3
g two_int     -f lavfi -i $BG,setfield=tff -frames:v 2 $I
g anim_int    -f lavfi -i testsrc2=s=720x480:r=30000/1001:d=5,setfield=tff -f lavfi -i sine=d=5:r=48000 $I -c:a ac3
for c in still_prog still_int still_int_music two_int anim_int; do
  for filt in "bwdif=deint=interlaced,scale=854:480,setsar=1" "yadif=deint=interlaced,scale=854:480,setsar=1" "scale=854:480,setsar=1"; do
    $F/ffmpeg -nostdin -v error -y -f mpeg -i $c.vob -map 0:v:0 -map "0:a:0?" -vf "$filt" -c:v libx264 -preset superfast -crf 19 -pix_fmt yuv420p -c:a aac -ac 2 -movflags +faststart -f mp4 o.mp4 2>err; r=$?
    echo "$c | ${filt%%,*} | exit $r | $($F/ffprobe -v error -count_frames -select_streams v -show_entries stream=nb_read_frames,start_time,duration -of csv=p=0 o.mp4) | $(head -c 120 err | tr '\n' ' ')"
  done
done
