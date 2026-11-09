# Grouper

An Ableton Live extension for one-click recording/playback mode recall and Arm / Solo /
Mute control over groups of tracks.

Grouper gives you three independent ways to control multiple tracks at once:

1. **Record and Playback modes** — capture the current Arm and Mute state of every track
   into two per-project snapshots, then recall either complete configuration from any
   Audio or MIDI track's right-click menu.
2. **Custom track groups** — define your own named groups of tracks (they don't have to be
   adjacent, or belong to a native Ableton Group Track) via a grid-based editor, then arm,
   solo, or mute the whole group from a right-click menu.
3. **Native Group Track actions** — right-click any track and arm/solo/mute (or
   disarm/unsolo/unmute) every child of that track in one click, using Ableton's built-in
   Group Track hierarchy directly. No setup required.

## Install

Use a Live 12 Beta build with Ableton Extensions support. Build the package
using the [development steps](#development), or use a supplied
`Grouper-1.1.0.ablx`. Place it in `User Library/Extensions/` and check that
Grouper is enabled in Live's **Settings → Extensions**. Right-click an Audio
or MIDI track to open **Manage Groups and Modes…**.

## Record and Playback modes

1. Put the Set into your desired recording configuration.
2. Right-click an Audio or MIDI track and choose **Manage Groups and Modes…**.
3. Click **Capture Current** on the Record Mode card, then **Save**.
4. Repeat for Playback Mode after arranging the desired playback configuration.

After both snapshots are captured, right-click any Audio or MIDI track and choose
**Apply Record Mode** or **Apply Playback Mode**. Grouper restores only Arm and Mute;
volume, pan, sends, solo, devices, clips, and routing are left untouched. Each complete
mode change is grouped into one Live undo step.

The capture buttons use the state visible when the management dialog opened. If you add,
remove, or substantially rename tracks, open the dialog and recapture both modes.

## Custom track groups

Right-click any track (or the track header area) and choose **Manage Groups and Modes…** to
open the group editor. It's a grid: rows are your tracks, columns are your groups.

- Click a cell to add/remove that track from a group.
- Click and drag across cells to paint several at once.
- Click a group's colored dot to select or clear every visible track for that group.
- Use the search box to filter tracks while editing a large set.
- The **R / S / M** badges next to each track name show its current Arm / Solo / Mute
  state as of when you opened the dialog.

Once you save, each group gets its own **Arm Group / Disarm Group**,
**Solo Group / Unsolo Group**, and **Mute Group / Unmute Group** entries in the
right-click menu of any track.

Groups and mode snapshots are stored per-project (keyed off a hash of the current Live
Set's track names), so different projects keep independent definitions. Existing Grouper
1.0 group files are migrated automatically when first saved by a newer version.

## Native Group Track actions

Right-click any track that belongs to a native Ableton Group Track and you'll see
**Arm Group Track** / **Disarm Group Track** (Solo/Mute are currently disabled — see
below). This acts on the native Group Track hierarchy (`Track.groupTrack`) — no
configuration needed, and nothing is persisted to disk.

**Right-click a track that's *inside* the group, not the group's own header** — Live's
Extensions SDK (beta) doesn't currently expose a context-menu hook on a Group Track's own
header, only on ordinary Audio/MIDI tracks. So Grouper resolves the whole family from
whichever member track you clicked, and applies the action to every sibling under that
same group, including the one you clicked. Clicking this on a track that isn't in any
group is a harmless no-op.

Solo/Mute Group Track are commented out in the source (`NATIVE_GROUP_ACTIONS` in
`src/extension.ts`) to keep the right-click menu shorter — flip that constant back to
`GROUP_ACTIONS` to re-enable them.

## Development

Use Node.js 24.14.1 or later. If the vendor archives are missing, get the Ableton
Extensions SDK and CLI `1.0.0-beta.0` archives in `vendor/` with the names
specified in [package.json](package.json).

```bash
npm install
npm start        # launches the dev loop against a running copy of Live
                  # (enable Developer Mode in Live > Preferences > Extensions first)
npm run build     # production build to dist/extension.js
npm run package   # produces Grouper-<version>.ablx
```

See the [Ableton Extensions SDK docs](https://extensions.ableton.com) for how to install
a packaged `.ablx` into Live outside of dev mode.
