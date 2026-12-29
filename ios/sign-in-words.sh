#!/bin/bash
# Clerk's sign-in screen is headed "Continue to <the Clerk application's name>", which for every app on the shared
# account is "Self Deprecated", and ClerkKitUI has no setting for it. This build phase adds our words for those two lines
# to the app's copy of ClerkKitUI's English strings, which leave out a line whose English is its key. A translation has
# them all, so it fails the build if a new Clerk version no longer has these two.
set -euo pipefail

bundle=$(echo "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH"/*_ClerkKitUI.bundle)
say() {
  plutil -extract "$1" raw -o /dev/null "$bundle/de.lproj/Localizable.strings" ||
    { echo "error: ClerkKitUI no longer says \"$1\" ($bundle)"; exit 1; }
  plutil -replace "$1" -string "$2" "$bundle/en.lproj/Localizable.strings"
}
say "Continue to %@" "Sign in to Slipway"
say "Welcome! Sign in to continue" "Use your Self Deprecated account."
