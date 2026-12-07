#!/usr/bin/env bash
# Builds the Android project from the Capacitor template plus our customisations.
set -euo pipefail
node scripts/prepare-libs.mjs
[ -d android ] || npx cap add android
A=android/app
cp android-custom/MainActivity.java android-custom/FileOpenerPlugin.java $A/src/main/java/kr/site/dwgviewer/
cp android-custom/AndroidManifest.xml $A/src/main/AndroidManifest.xml
cp android-custom/app-build.gradle $A/build.gradle
base64 -d android-custom/keystore.b64 > $A/dwgviewer.keystore
echo "8dfd2e400ce16a55a348ea06299d4b5f1941b8a4d36a04e060cb6cbf45e6d49a  $A/dwgviewer.keystore" | sha256sum -c -
R=$A/src/main/res
rm -f $R/drawable*/splash.png
cp android-custom/splash.xml $R/drawable/splash.xml
sed -i 's/#FFFFFF/#12161C/' $R/values/ic_launcher_background.xml
# app icons: pre-rendered PNGs (JG monogram)
cp -r android-custom/res/. $R/
npx cap sync android
