#!/bin/sh
# A.R.T. dashboard "launch" tile: start one screensaver now without changing the selected idle one.
# ScreenSaverEngine -module only takes Apple's own modules, so select it, start, and put the old choice back.
# usage: saver.sh "<module name>" "<path to .saver>"
old=$(mktemp)
defaults -currentHost export com.apple.screensaver "$old"
defaults -currentHost write com.apple.screensaver moduleDict -dict moduleName "$1" path "$2" type 0
open -a ScreenSaverEngine
sleep 3
defaults -currentHost import com.apple.screensaver "$old"
rm -f "$old"
