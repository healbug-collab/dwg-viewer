#!/usr/bin/env bash
# Builds the Android project from the Capacitor template plus our customisations.
set -euo pipefail
node scripts/prepare-libs.mjs
[ -d android ] || npx cap add android
A=android/app
cp android-custom/MainActivity.java $A/src/main/java/kr/site/dwgviewer/MainActivity.java
cp android-custom/AndroidManifest.xml $A/src/main/AndroidManifest.xml
cp android-custom/app-build.gradle $A/build.gradle
base64 -d android-custom/keystore.b64 > $A/dwgviewer.keystore
echo "8dfd2e400ce16a55a348ea06299d4b5f1941b8a4d36a04e060cb6cbf45e6d49a  $A/dwgviewer.keystore" | sha256sum -c -
R=$A/src/main/res
rm -f $R/drawable*/splash.png
cp android-custom/splash.xml $R/drawable/splash.xml
sed -i 's/#FFFFFF/#12161C/' $R/values/ic_launcher_background.xml
# app icons from the SVGs (keeps the template icons if ImageMagick is missing)
if command -v convert >/dev/null; then
  for d in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144 xxxhdpi:192; do
    n=${d#*:}; dir=$R/mipmap-${d%%:*}; f=$(( n * 108 / 48 ))
    convert -background none -density 600 www/icon.svg -resize ${n}x${n} $dir/ic_launcher.png
    convert -background none -density 600 www/icon.svg -resize ${n}x${n} \( +clone -alpha extract -fill black -colorize 100 -fill white -draw "circle $((n/2)),$((n/2)) $((n/2)),0" \) -alpha off -compose CopyOpacity -composite $dir/ic_launcher_round.png || cp $dir/ic_launcher.png $dir/ic_launcher_round.png
    convert -background none -density 600 android-custom/icon-foreground.svg -resize ${f}x${f} $dir/ic_launcher_foreground.png
  done
else
  echo "ImageMagick not found: keeping template icons"
fi
npx cap sync android
