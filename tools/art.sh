#!/usr/bin/env bash
# Rebuild from project SVG and background art with Inkscape, ImageMagick 7 and Inter.
set -eu
cd "$(dirname "$0")/.."
mkdir -p design/{ios/AppIcon.appiconset,android,splash} store/{play,apple}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ink='#071719'
mint='#A6F2CE'
font=$(fc-match -f '%{file}' 'Inter:style=Bold')
reg=$(fc-match -f '%{file}' 'Inter')
svg(){
cat > "design/$1.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="1024" height="1024">
$2
<g fill="$3" transform="translate(50 50) scale($4) translate(-50 -50)">
<path d="M18 51C14 27 31 13 53 13C65 13 75 17 83 26L70 39C61 29 49 28 41 34C36 38 35 42 36 46Z"/>
<path d="M82 49C86 73 69 87 47 87C40 87 34 86 29 83L14 89L19 72L30 61C39 71 51 72 59 66C64 62 65 58 64 54Z"/>
<rect x="14" y="43.5" width="72" height="13" rx="6.5" transform="rotate(-19 50 50)"/>
</g></svg>
SVG
inkscape "design/$1.svg" -w 2048 -o "$tmp/$1.png" >/dev/null
}
svg icon "<rect width='100' height='100' fill='$ink'/>" "$mint" .91
svg mark '' "$mint" 1
svg adaptive '' "$mint" .67
svg mono '' white .67
rgb(){ magick "$tmp/icon.png" -resize "$1" -strip "PNG24:$2"; }
rgba(){ magick "$tmp/$1.png" -resize "$2" -strip "PNG32:$3"; }
rgb 1024 store/apple/icon.png
rgb 512 store/play/icon.png
cp store/apple/icon.png design/ios/AppIcon.appiconset/AppIcon.png
echo '{"images":[{"filename":"AppIcon.png","idiom":"universal","platform":"ios","size":"1024x1024"}],"info":{"author":"xcode","version":1}}' > design/ios/AppIcon.appiconset/Contents.json
for spec in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144 xxxhdpi:192;do
 d=${spec%:*}; s=${spec#*:}; p=design/android/mipmap-$d; mkdir -p "$p"
 rgb "$s" "$p/ic_launcher.png"
 rgba adaptive "$((s*9/4))" "$p/ic_foreground.png"
 rgba mono "$((s*9/4))" "$p/ic_mono.png"
 magick "$tmp/mono.png" -trim +repage -resize "$((s*5/12))" -gravity center -background none -extent "$((s/2))x$((s/2))" "PNG32:$p/ic_notify.png"
done
for v in 26 33;do
 p=design/android/mipmap-anydpi-v$v; mkdir -p "$p"
 m=''
 if [ "$v" = 33 ];then m='<monochrome android:drawable="@mipmap/ic_mono"/>';fi
 echo "<adaptive-icon xmlns:android=\"http://schemas.android.com/apk/res/android\"><background android:drawable=\"@color/seyru_ink\"/><foreground android:drawable=\"@mipmap/ic_foreground\"/>$m</adaptive-icon>" > "$p/ic_launcher.xml"
done
mkdir -p design/android/values
echo '<resources><color name="seyru_ink">#071719</color></resources>' > design/android/values/seyru.xml
rgba mark 1024 design/splash/mark.png
rgba mark 96 "$tmp/sign.png"
magick design/silk.png -resize '1024x500^' -gravity center -extent 1024x500 -gravity northwest "$tmp/sign.png" -geometry +95+131 -composite -font "$font" -pointsize 86 -kerning -4 -fill white -annotate +202+113 'seyru' -font "$reg" -pointsize 32 -kerning 0 -fill "$mint" -annotate +112+260 'Just between us.' -strip PNG24:store/play/feature.png
