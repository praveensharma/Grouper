import {
  initialize,
  MidiTrack,
  Track,
  type ActivationContext,
  type ContextMenuScope,
  type ExtensionContext,
  type Handle,
} from "@ableton-extensions/sdk";
import * as fs from "node:fs";
import * as path from "node:path";

// esbuild inlines this HTML file as a string for production builds.
import bundledInterface from "../ui/interface.html";

const API_VERSION = "1.0.0" as const;

/** A persisted reference to a track. Matched primarily by index, falling
 * back to name if the track list has been reordered since the group was
 * saved (e.g. tracks inserted/removed elsewhere in the set). If more than
 * one current track shares that name, the reference is left unresolved
 * rather than guessed at — groups apply the same value to every member so a
 * wrong guess was merely redundant, but modes carry a distinct value per
 * track, where a wrong guess would apply someone else's state. */
interface TrackRef {
  index: number;
  name: string;
}

interface TrackGroup {
  id: string;
  name: string;
  tracks: TrackRef[];
}

type ModeId = "record" | "playback";

interface TrackModeState extends TrackRef {
  arm: boolean;
  mute: boolean;
}

interface TrackMode {
  id: ModeId;
  tracks: TrackModeState[];
}

interface StoredConfiguration {
  groups: TrackGroup[];
  modes: TrackMode[];
}

/** The three toggleable track properties a group can drive. */
type GroupAction = "arm" | "solo" | "mute";

const GROUP_ACTIONS: GroupAction[] = ["arm", "solo", "mute"];

const ACTION_LABELS: Record<GroupAction, { on: string; off: string }> = {
  arm: { on: "Arm Group", off: "Disarm Group" },
  solo: { on: "Solo Group", off: "Unsolo Group" },
  mute: { on: "Mute Group", off: "Unmute Group" },
};

const MODE_IDS: ModeId[] = ["record", "playback"];

const MODE_LABELS: Record<ModeId, string> = {
  record: "Apply Record Mode",
  playback: "Apply Playback Mode",
};

/**
 * Labels for the native-Group-Track actions (see registerNativeGroupActions).
 * Deliberately worded differently from ACTION_LABELS above so the two
 * mechanisms — Grouper's own saved groups vs. Ableton's built-in Group
 * Tracks — don't look identical in a crowded right-click menu.
 */
const NATIVE_ACTION_LABELS: Record<GroupAction, { on: string; off: string }> = {
  arm: { on: "Arm Group Track", off: "Disarm Group Track" },
  solo: { on: "Solo Group Track", off: "Unsolo Group Track" },
  mute: { on: "Mute Group Track", off: "Unmute Group Track" },
};

const STORAGE_FILE_NAME = "track-groups.json";
const TRACK_SCOPES: ContextMenuScope<typeof API_VERSION>[] = [
  "AudioTrack",
  "MidiTrack",
];

/**
 * Deterministic FNV-1a hash, used only to turn a track-name list into a
 * short, stable folder name — not a security-sensitive hash.
 */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function activate(activation: ActivationContext) {
  const context = initialize(activation, API_VERSION);
  const { application, commands, environment, ui } = context;

  let groupMenuUnregisterFns: Array<() => Promise<void>> = [];
  const registeredCommandIds = new Set<string>();

  /**
   * The SDK exposes no project/file identity at all (no name, no path, on
   * Song/Application/Environment) — so "current project" is approximated by
   * hashing the current, sorted track-name list. This is imperfect (two
   * projects with identical track names collide; renaming every track
   * changes the key), but it's the only signal available, and it keeps
   * groups from one Live Set silently applying to tracks in a completely
   * different one. Computed fresh on every call, never cached, since the
   * user can switch Live Sets without this extension process restarting.
   */
  function currentProjectKey(): string {
    const names = application.song.tracks.map((t) => t.name).sort().join(" ");
    return fnv1aHex(names);
  }

  function groupsStoragePath(): string | undefined {
    if (!environment.storageDirectory) return undefined;
    return path.join(
      environment.storageDirectory,
      "projects",
      currentProjectKey(),
      STORAGE_FILE_NAME,
    );
  }

  /** Always reads from disk — never trust a cached copy across a potential project switch. */
  function currentConfiguration(): StoredConfiguration {
    return loadConfiguration(groupsStoragePath());
  }

  function currentGroups(): TrackGroup[] {
    return currentConfiguration().groups;
  }

  /**
   * Resolves a saved track reference to a live Track. Prefers an exact
   * index+name match; otherwise falls back to name, but only when exactly
   * one current track has that name. If several tracks share the name, the
   * host has no persistent per-track identifier to break the tie with, so
   * the reference is left unresolved rather than guessing which one it was.
   */
  function findTrack(ref: TrackRef): Track<typeof API_VERSION> | null {
    const tracks = application.song.tracks;
    const byIndex = tracks[ref.index];
    if (byIndex && byIndex.name === ref.name) return byIndex;

    const nameMatches = tracks.filter((track) => track.name === ref.name);
    return nameMatches.length === 1 ? nameMatches[0] : null;
  }

  /** Resolves each ref to a live track, silently dropping ones that no longer resolve. */
  function resolveTracks<T extends TrackRef>(
    refs: T[],
  ): Array<{ ref: T; track: Track<typeof API_VERSION> }> {
    return refs
      .map((ref) => ({ ref, track: findTrack(ref) }))
      .filter(
        (item): item is { ref: T; track: Track<typeof API_VERSION> } => item.track !== null,
      );
  }

  function setGroupProperty(groupId: string, action: GroupAction, value: boolean) {
    const group = currentGroups().find((g) => g.id === groupId);
    if (!group) return;
    for (const { track } of resolveTracks(group.tracks)) {
      applyAction(track, action, value);
    }
  }

  function applyMode(modeId: ModeId) {
    const mode = currentConfiguration().modes.find((candidate) => candidate.id === modeId);
    if (!mode) {
      console.log(`grouper: ${modeId} mode has not been captured yet.`);
      return;
    }

    // Make the complete mode change one user-facing undo step. Every value
    // is an absolute assignment (not a toggle), so a single pass produces
    // the same end state as capturing it did — this does not, and cannot,
    // guard against Live's own "Exclusive Arm" preference silently
    // disarming another track as arm is set here; that's Live's behavior,
    // not something Grouper can override via the Extensions API.
    context.withinTransaction(() => {
      const failures = new Set<string>();
      for (const { ref: state, track } of resolveTracks(mode.tracks)) {
        if (!setTrackPropertySafely(track, "arm", state.arm)) failures.add(track.name);
        if (!setTrackPropertySafely(track, "mute", state.mute)) failures.add(track.name);
      }
      if (failures.size > 0) {
        console.log(
          `grouper: ${modeId} mode applied, but failed to fully update: ${[...failures].join(", ")}`,
        );
      }
    });
  }

  function commandIdsForGroup(groupId: string) {
    const ids = {} as Record<GroupAction, { onId: string; offId: string }>;
    for (const action of GROUP_ACTIONS) {
      ids[action] = {
        onId: `grouper.${action}.on.${groupId}`,
        offId: `grouper.${action}.off.${groupId}`,
      };
    }
    return ids;
  }

  function ensureGroupCommandsRegistered(groupId: string) {
    const ids = commandIdsForGroup(groupId);
    for (const action of GROUP_ACTIONS) {
      const { onId, offId } = ids[action];
      if (!registeredCommandIds.has(onId)) {
        commands.registerCommand(onId, () => setGroupProperty(groupId, action, true));
        registeredCommandIds.add(onId);
      }
      if (!registeredCommandIds.has(offId)) {
        commands.registerCommand(offId, () => setGroupProperty(groupId, action, false));
        registeredCommandIds.add(offId);
      }
    }
    return ids;
  }

  /**
   * Rebuilds the context-menu entries from whichever project's groups are
   * current right now. Called at startup and whenever the manage dialog is
   * opened or saved — those are the only points this extension can resync
   * to a different Live Set, since the SDK has no "project changed" event.
   * If you switch Sets without opening "Manage Track Groups…" first, menu
   * entries may still show the previous Set's group names until you do;
   * triggering them is harmless (setGroupProperty re-reads the current
   * project's groups and no-ops if the id isn't found there).
   *
   * Accepts an already-loaded groups list so callers that just read or wrote
   * the configuration can reuse it instead of triggering another disk read.
   */
  async function refreshGroupContextMenus(groups: TrackGroup[] = currentGroups()) {
    for (const unregister of groupMenuUnregisterFns) {
      await unregister();
    }
    groupMenuUnregisterFns = [];

    for (const group of groups) {
      const ids = ensureGroupCommandsRegistered(group.id);
      for (const scope of TRACK_SCOPES) {
        for (const action of GROUP_ACTIONS) {
          const { onId, offId } = ids[action];
          const { on, off } = ACTION_LABELS[action];
          const unregisterOn = await ui.registerContextMenuAction(
            scope,
            `${on}: ${group.name}`,
            onId,
          );
          const unregisterOff = await ui.registerContextMenuAction(
            scope,
            `${off}: ${group.name}`,
            offId,
          );
          groupMenuUnregisterFns.push(unregisterOn, unregisterOff);
        }
      }
    }
  }

  async function openManageDialog() {
    // Resync to whatever project is current before showing anything, in
    // case the user switched Live Sets since the last sync point.
    const { groups, modes } = currentConfiguration();
    await refreshGroupContextMenus(groups);

    const tracks = application.song.tracks.map((track, index) => ({
      index,
      name: track.name,
      type: track instanceof MidiTrack ? "midi" : "audio",
      // Live state snapshot — reflects the moment the dialog opens, not
      // continuously; the dialog has no live connection back to Live.
      arm: track.arm,
      solo: track.solo,
      mute: track.mute,
    }));
    // Escape "<" so a track/group name containing "</script>" can't break
    // out of the inline <script> tag the JSON is embedded in below.
    const initialData = JSON.stringify({ tracks, groups, modes }).replace(/</g, "\\u003c");
    const html = bundledInterface.replace(
      "/*__INITIAL_DATA__*/",
      `window.__INITIAL_DATA__ = ${initialData};`,
    );
    const url = `data:text/html,${encodeURIComponent(html)}`;

    let result: string;
    try {
      result = await ui.showModalDialog(url, 640, 640);
    } catch {
      return;
    }
    if (!result) return;

    let saved: StoredConfiguration;
    try {
      saved = JSON.parse(result);
    } catch (error) {
      console.log(`grouper: could not parse dialog result: ${error}`);
      return;
    }

    saveConfiguration(groupsStoragePath(), saved);
    await refreshGroupContextMenus(saved.groups);
  }

  commands.registerCommand("grouper.manageGroups", () => {
    openManageDialog();
  });

  for (const modeId of MODE_IDS) {
    commands.registerCommand(`grouper.mode.${modeId}`, () => applyMode(modeId));
  }

  for (const scope of TRACK_SCOPES) {
    for (const modeId of MODE_IDS) {
      ui.registerContextMenuAction(
        scope,
        MODE_LABELS[modeId],
        `grouper.mode.${modeId}`,
      ).catch((error) => {
        console.log(`grouper: failed to register "${MODE_LABELS[modeId]}": ${error}`);
      });
    }
    ui.registerContextMenuAction(
      scope,
      "Manage Groups and Modes…",
      "grouper.manageGroups",
    ).catch((error) => {
      console.log(`grouper: failed to register menu action: ${error}`);
    });
  }

  refreshGroupContextMenus().catch((error) => {
    console.log(`grouper: failed to register group menus: ${error}`);
  });

  registerNativeGroupActions(context);
}

/**
 * Arm/Solo/Mute for Ableton's own built-in Group Tracks — completely
 * separate from Grouper's saved groups above. No persistence, no
 * project-key hashing, nothing to save, since the SDK already exposes
 * Live's native hierarchy directly via `Track.groupTrack`.
 *
 * Confirmed against real Live: a Group Track's own header does not fire
 * either the "AudioTrack" or "MidiTrack" ContextMenuScope (the SDK's beta
 * type definitions have no dedicated Group Track scope at all), so a menu
 * item can never be registered directly on a group's own right-click menu
 * in this API version. Instead, these actions trigger from any *member*
 * track of a group — regular AudioTrack/MidiTrack instances, so the scope
 * fires normally — and resolve the whole family (every sibling, including
 * whichever track you actually clicked) via that track's `groupTrack`
 * pointer.
 *
 * Also note: the SDK gives no way to show a menu item only on tracks that
 * belong to a group, so these entries appear on every track. Clicking one
 * on a track with no group is a harmless no-op (logged, not surfaced to
 * the user) rather than an error.
 */
// Trimmed to just arm/disarm for now to keep the right-click menu less
// busy — flip back to GROUP_ACTIONS to re-enable Solo/Mute Group Track.
const NATIVE_GROUP_ACTIONS: GroupAction[] = ["arm"];

function registerNativeGroupActions(context: ExtensionContext<typeof API_VERSION>) {
  const { application, commands, ui } = context;

  function findChildTracks(groupTrack: Track<typeof API_VERSION>): Track<typeof API_VERSION>[] {
    const groupId = groupTrack.handle.id.toString();
    return application.song.tracks.filter(
      (t) => t.groupTrack?.handle.id.toString() === groupId,
    );
  }

  /**
   * Resolves the right-clicked track to "the whole group family" it should
   * act on. If the track itself has children, use those (kept in case a
   * future Live/SDK version does surface group headers under these
   * scopes). Otherwise, if the track is a member of a group, act on every
   * sibling under that same parent, including the clicked track itself.
   */
  function resolveGroupFamily(clicked: Track<typeof API_VERSION>): Track<typeof API_VERSION>[] {
    const ownChildren = findChildTracks(clicked);
    if (ownChildren.length > 0) return ownChildren;

    const parent = clicked.groupTrack;
    if (parent) return findChildTracks(parent);

    return [];
  }

  function setNativeGroupProperty(handle: Handle, action: GroupAction, value: boolean) {
    const track = context.getObjectFromHandle(handle, Track);
    const family = resolveGroupFamily(track);
    if (family.length === 0) {
      console.log(
        `grouper: "${track.name}" isn't in a Group Track — nothing to ${action}.`,
      );
      return;
    }
    for (const member of family) {
      applyAction(member, action, value);
    }
  }

  for (const action of NATIVE_GROUP_ACTIONS) {
    commands.registerCommand(`grouper.native.${action}.on`, (handle) =>
      setNativeGroupProperty(handle as Handle, action, true),
    );
    commands.registerCommand(`grouper.native.${action}.off`, (handle) =>
      setNativeGroupProperty(handle as Handle, action, false),
    );
  }

  for (const scope of TRACK_SCOPES) {
    for (const action of NATIVE_GROUP_ACTIONS) {
      const { on, off } = NATIVE_ACTION_LABELS[action];
      ui.registerContextMenuAction(scope, on, `grouper.native.${action}.on`).catch(
        (error: unknown) => {
          console.log(`grouper: failed to register "${on}": ${error}`);
        },
      );
      ui.registerContextMenuAction(scope, off, `grouper.native.${action}.off`).catch(
        (error: unknown) => {
          console.log(`grouper: failed to register "${off}": ${error}`);
        },
      );
    }
  }
}

function applyAction(track: Track<typeof API_VERSION>, action: GroupAction, value: boolean) {
  setTrackPropertySafely(track, action, value);
}

/** Returns false (and logs) if the write throws, so callers that need to
 * know about partial failure — e.g. to report which tracks a mode change
 * didn't fully apply to — can aggregate it instead of it disappearing into
 * the log alongside everything else. */
function setTrackPropertySafely(
  track: Track<typeof API_VERSION>,
  action: GroupAction,
  value: boolean,
): boolean {
  try {
    if (action === "arm") track.arm = value;
    else if (action === "solo") track.solo = value;
    else track.mute = value;
    return true;
  } catch (error) {
    console.log(`grouper: could not set ${action} on "${track.name}": ${error}`);
    return false;
  }
}

function loadConfiguration(storagePath: string | undefined): StoredConfiguration {
  if (!storagePath) return { groups: [], modes: [] };
  try {
    const raw = fs.readFileSync(storagePath, "utf8");
    const parsed = JSON.parse(raw);

    // Versions before 1.1 stored the groups array directly. Accept that
    // shape indefinitely so upgrading never discards existing groups.
    if (Array.isArray(parsed)) {
      return { groups: parsed, modes: [] };
    }

    return {
      groups: Array.isArray(parsed?.groups) ? parsed.groups : [],
      modes: Array.isArray(parsed?.modes) ? parsed.modes.filter(isValidTrackMode) : [],
    };
  } catch {
    return { groups: [], modes: [] };
  }
}

/** Guards against a hand-edited or corrupted config entry that has an id but
 * no tracks array — applyMode calls `.map` on this unconditionally. */
function isValidTrackMode(mode: unknown): mode is TrackMode {
  return (
    typeof mode === "object" &&
    mode !== null &&
    typeof (mode as TrackMode).id === "string" &&
    Array.isArray((mode as TrackMode).tracks)
  );
}

function saveConfiguration(
  storagePath: string | undefined,
  configuration: StoredConfiguration,
) {
  if (!storagePath) return;
  fs.mkdirSync(path.dirname(storagePath), { recursive: true });
  fs.writeFileSync(storagePath, JSON.stringify(configuration, null, 2));
}
