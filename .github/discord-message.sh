#!/usr/bin/env bash
# Prints the Discord message for this release as JSON (see release.yml).
# Needs NAME, TAG, GITHUB_REPOSITORY, GITHUB_SHA; ASKED=true posts a beta too.
set -euo pipefail
BETA=""
case "$TAG" in *-*) BETA=1 ;; esac
if [ -n "$BETA" ] && [ "${ASKED:-}" != "true" ]; then
  echo "Pre-release: not announced." >&2
  exit 3
fi
URL="https://github.com/$GITHUB_REPOSITORY/releases/tag/$TAG"
TITLE="🔌 $NAME $TAG Released!"
DESC="A new version of the $NAME plugin is now available."
[ -f discord.md ] && DESC="$(head -c 3500 discord.md)"
if [ -n "$BETA" ]; then
  TITLE="🧪 $NAME $TAG (beta) is ready to test"
  DESC="$DESC"$'\n\n'"**This is a beta.** Testers are welcome; the stable version stays on the releases page."
fi
# The picture under the text: an animation if there is one (Discord plays a GIF there), else the still.
IMAGE=""
if [ -f docs/discord.gif ]; then IMAGE="https://raw.githubusercontent.com/$GITHUB_REPOSITORY/$GITHUB_SHA/docs/discord.gif"
elif [ -f docs/discord.png ]; then IMAGE="https://raw.githubusercontent.com/$GITHUB_REPOSITORY/$GITHUB_SHA/docs/discord.png"; fi
jq -n --arg title "$TITLE" --arg desc "$DESC" --arg url "$URL" --arg image "$IMAGE" '
  {embeds: [({title: $title, description: $desc, url: $url, color: 1941124,
     fields: [{name: "Download", value: "[View Release](\($url))"}]}
     + (if $image != "" then {image: {url: $image}} else {} end))]}'
