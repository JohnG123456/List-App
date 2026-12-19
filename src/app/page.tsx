"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ListChecks,
  Mail,
  Plus,
  Mic,
  Paperclip,
  X,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  CalendarSearch,
  Camera,
  Eraser,
  FileUp,
  Repeat,
  ScanLine,
  Share2,
  Star,
  Search,
  Settings,
  Sparkles,
  Square,
  Volume2,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import type {
  Attachment,
  Household,
  Item,
  ItemUpdate,
  List,
  Member,
  NewItem,
  ReleaseResult,
} from "@/lib/types";
import type { SortDirection } from "@/lib/display";
import {
  addDays,
  bumpEpisode,
  groupItems,
  groupNames,
  initialsFor,
  initialsFromEmail,
  isSnoozed,
  canRecommend,
  listsInGroup,
  localDateKey,
  profileInitials,
  watchVerdict,
} from "@/lib/display";
import { matchLocalCommand } from "@/lib/commands";
import { shareChoices, shareText } from "@/lib/share";
import {
  formatEpisode,
  isAhead,
  latestByShow,
  matchHistory,
  parseEpisode,
  progressUpdate,
} from "@/lib/progress";
import { modelLabel } from "@/lib/models";
import { attachFile, removeFiles, shrinkPhoto } from "@/lib/attachments";
import PillRail from "@/components/PillRail";
import EditSheet from "@/components/EditSheet";
import ItemRow from "@/components/ItemRow";

// How long a ticked item stays in the open list, crossed out, before it moves
// to the done section. Long enough to see it happen.
const COMPLETED_HOLD_MS = 1000;

// How long newly added items keep their green NEW state after you open the
// list they landed in.
const FRESH_HOLD_MS = 2600;

const LAST_GROUP_KEY = "list-app:last-group";
const SORT_KEY = "list-app:sort";
const WATCHER_KEY = "list-app:watcher";

// The "Sorted TV" Home Screen icon opens here, and lands on the TV pill.
const TV_PATH = "/tv";
// How long the TV icon has to be out of view before it goes back to TV.
const TV_RESET_AFTER_MS = 60 * 1000;


function isTvApp() {
  return typeof window !== "undefined" && window.location.pathname === TV_PATH;
}

// The TV filter: everything, shows watched together, or one person's own.
// Anything else is a viewing profile's name.
const ALL_SHOWS = "";
const TOGETHER = "together";

// What you say to stop dictating and send it. Longer phrases sit first so
// "create my list" doesn't leave a stray "my" behind after a looser match.
const SUBMIT_TRIGGERS = [
  "create the list",
  "create my list",
  "create list",
  "make the list",
  "make my list",
  "make list",
  "that's it",
  "send it",
  "go ahead",
  "go",
  "done",
];

// What you say to put it straight on the list on screen, skipping Claude.
// "directly" and "ad direct" are how dictation often hears it.
const DIRECT_TRIGGERS = ["add directly", "add direct", "ad directly", "ad direct"];

/**
 * Finds a spoken submit phrase and strips it off.
 *
 * Only matched at the very end of what has been said so far. Matching anywhere
 * would fire halfway through a sentence: "make a list of things for the shops"
 * would submit on "make a list", and "go to the hardware store" on "go".
 */
function extractSubmitTrigger(text: string): {
  triggered: false | "claude" | "direct";
  cleaned: string;
} {
  // Speech recognition adds trailing punctuation and curly apostrophes.
  const normalised = text.replace(/\u2019/g, "'").replace(/[.!?,;\s]+$/, "");
  const lower = normalised.toLowerCase();

  // Direct first, so it is never mistaken for a sort-it-out phrase.
  const phrases = [
    ...DIRECT_TRIGGERS.map((phrase) => ({ phrase, kind: "direct" as const })),
    ...SUBMIT_TRIGGERS.map((phrase) => ({ phrase, kind: "claude" as const })),
  ];

  for (const { phrase, kind } of phrases) {
    if (!lower.endsWith(phrase)) continue;

    const start = normalised.length - phrase.length;
    // Must be a whole word, so "mango" doesn't end the list on "go".
    if (start > 0 && /[a-z0-9]/i.test(normalised[start - 1])) continue;

    const cleaned = normalised.slice(0, start).replace(/[.,;!?\s]+$/, "").trim();
    return { triggered: kind, cleaned };
  }

  return { triggered: false, cleaned: text };
}

type Receipt = {
  message: string;
  jumps: { group: string; label: string }[];
  undo: () => void | Promise<void>;
};

export default function Home() {
  const supabase = useMemo(() => createClient(), []);

  const [lists, setLists] = useState<List[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [household, setHousehold] = useState<Household | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);

  const [userId, setUserId] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(null);

  const [activeGroup, setActiveGroup] = useState<string>("");
  const [showDone, setShowDone] = useState<Record<string, boolean>>({});
  const [settlingIds, setSettlingIds] = useState<Set<string>>(new Set());
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const [freshListIds, setFreshListIds] = useState<Set<string>>(new Set());

  const [dictation, setDictation] = useState("");
  const [isRecording, setIsRecording] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  // Which model handled the last capture and how long it took, shown under the
  // result while models are being compared in Settings.
  const [via, setVia] = useState<{ model: string; ms: number } | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [isReading, setIsReading] = useState(false);
  const [isEmailing, setIsEmailing] = useState(false);
  // Email me opens a sheet saying what goes where, and its Send button is the
  // confirmation, so a bumped button never sends anything.
  const [shareOpen, setShareOpen] = useState(false);
  const [shareKey, setShareKey] = useState("pill");
  // "me", "share" for the phone's share menu, or a household member's user id.
  const [shareTo, setShareTo] = useState("me");
  const [householdEmails, setHouseholdEmails] = useState<
    { user_id: string; email: string }[]
  >([]);
  const [onlyRecommended, setOnlyRecommended] = useState(false);
  const [recommendingItem, setRecommendingItem] = useState<Item | null>(null);
  const [recommendDraft, setRecommendDraft] = useState("");

  const [movingItem, setMovingItem] = useState<Item | null>(null);
  const [duingItem, setDuingItem] = useState<Item | null>(null);
  const [editingItem, setEditingItem] = useState<Item | null>(null);
  const [pickerFor, setPickerFor] = useState<"read" | "email" | null>(null);
  const [pickedLists, setPickedLists] = useState<Set<string>>(new Set());
  const [globalQuery, setGlobalQuery] = useState("");
  const [sortDirs, setSortDirs] = useState<Record<string, SortDirection>>({});
  const [isReadingPhoto, setIsReadingPhoto] = useState(false);
  // The photographed list itself, kept to attach to whatever is added from it.
  const [listPhoto, setListPhoto] = useState<File | null>(null);
  const [servicingItem, setServicingItem] = useState<Item | null>(null);
  const [watchQuery, setWatchQuery] = useState("");
  // Remembered per phone, so Dawn's opens on Dawn's and John's on John's.
  const [watcherFilter, setWatcherFilter] = useState<string>(ALL_SHOWS);
  const [isReadingProgress, setIsReadingProgress] = useState(false);
  const [isImportingNetflix, setIsImportingNetflix] = useState(false);
  const [showNetflixHelp, setShowNetflixHelp] = useState(false);
  const [picks, setPicks] = useState<
    { item_id: string; text: string; service: string | null; reason: string }[] | null
  >(null);
  const [isPicking, setIsPicking] = useState(false);
  const [isFindingDays, setIsFindingDays] = useState(false);
  const [findProgress, setFindProgress] = useState<string | null>(null);
  // Which archives (Watched, Didn't like) are opened out. Each opens on its own.
  const [openArchives, setOpenArchives] = useState<Set<string>>(new Set());

  const recognitionRef = useRef<SpeechRecognition | null>(null);
  // Dictation is started once and runs for minutes. Without this the voice
  // submit would call the handler captured on the render that started it,
  // which has stale items and no signed-in user.
  const captureRef = useRef<(text: string) => Promise<void>>(async () => {});
  const quickAddRef = useRef<(text: string) => Promise<void>>(async () => {});
  const shouldRecordRef = useRef(false);
  const dictationRef = useRef("");
  const activeGroupRef = useRef("");
  const settleTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const timers = settleTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    activeGroupRef.current = activeGroup;
    // The TV icon always opens on TV, so it shouldn't decide where the main
    // icon opens either.
    if (activeGroup && !isTvApp()) {
      try {
        window.localStorage.setItem(LAST_GROUP_KEY, activeGroup);
      } catch {
        // Private browsing can refuse storage; remembering the last list is a
        // convenience, not something worth failing over.
      }
    }
  }, [activeGroup]);

  useEffect(() => {
    let cancelled = false;

    async function loadData() {
      const [
        userResult,
        listsResult,
        itemsResult,
        householdResult,
        membersResult,
        attachmentsResult,
      ] = await Promise.all([
          supabase.auth.getUser(),
          supabase.from("lists").select("*").order("position", { ascending: true }),
          supabase
            .from("items")
            .select("*")
            .is("archived_at", null)
            .order("created_at", { ascending: true }),
          supabase.from("households").select("*").limit(1).maybeSingle(),
          supabase.from("household_members").select("*"),
          // Errors on a database without migration 0012 yet, which just
          // means no paperclips.
          supabase.from("item_attachments").select("*"),
        ]);

      if (cancelled) return;

      const user = userResult.data.user;
      setUserId(user?.id ?? null);
      setUserEmail(user?.email ?? null);

      const firstError = listsResult.error ?? itemsResult.error;
      if (firstError) setError(firstError.message);

      const loadedLists = listsResult.data ?? [];
      setLists(loadedLists);
      setItems(itemsResult.data ?? []);
      setAttachments(attachmentsResult.data ?? []);
      setHousehold(householdResult.data ?? null);

      const loadedMembers = membersResult.data ?? [];
      setMembers(loadedMembers);

      const me = loadedMembers.find((m) => m.user_id === user?.id);

      // Fill in your own initials the first time, so shared lists have
      // something to show against your name without a settings trip.
      if (me && !me.initials && user?.email) {
        const initials = initialsFromEmail(user.email);
        await supabase
          .from("household_members")
          .update({ initials })
          .eq("household_id", me.household_id)
          .eq("user_id", user.id);
        if (!cancelled) {
          setMembers((prev) =>
            prev.map((m) => (m.user_id === user.id ? { ...m, initials } : m))
          );
        }
      }

      try {
        const storedSort = window.localStorage.getItem(SORT_KEY);
        if (storedSort) setSortDirs(JSON.parse(storedSort));
        const storedWatcher = window.localStorage.getItem(WATCHER_KEY);
        if (storedWatcher) setWatcherFilter(storedWatcher);
      } catch {
        // A remembered sort order is a convenience, not worth failing over.
      }

      const names = groupNames(loadedLists);
      let remembered: string | null = null;
      try {
        remembered = window.localStorage.getItem(LAST_GROUP_KEY);
      } catch {
        remembered = null;
      }
      const tvGroup = isTvApp()
        ? loadedLists.find((l) => l.kind === "watch")?.group_name ?? null
        : null;
      setActiveGroup(
        tvGroup ??
          (remembered && names.includes(remembered) ? remembered : (names[0] ?? ""))
      );

      setLoading(false);

    }

    loadData();
    return () => {
      cancelled = true;
    };
  }, [supabase]);

  useEffect(() => {
    return () => {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    };
  }, []);

  // Live sync, so ticking milk off in the aisle shows on the other phone. The
  // incoming row always wins: it is the database's version, and losing your own
  // optimistic edit for a moment is better than the two of you disagreeing.
  useEffect(() => {
    const channel = supabase
      .channel("items-sync")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "items" },
        (payload) => {
          const row = payload.new as Item | null;
          const old = payload.old as { id?: string } | null;

          if (payload.eventType === "DELETE" && old?.id) {
            setItems((prev) => prev.filter((i) => i.id !== old.id));
            return;
          }
          if (!row?.id) return;
          if (row.archived_at) {
            setItems((prev) => prev.filter((i) => i.id !== row.id));
            return;
          }
          setItems((prev) =>
            prev.some((i) => i.id === row.id)
              ? prev.map((i) => (i.id === row.id ? row : i))
              : [...prev, row]
          );
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [supabase]);

  // New items hold their green state until you actually open the list they
  // landed in, then settle a couple of seconds later.
  useEffect(() => {
    if (!activeGroup || freshListIds.size === 0) return;
    const visible = listsInGroup(lists, activeGroup).map((l) => l.id);
    if (!visible.some((id) => freshListIds.has(id))) return;

    const timer = setTimeout(() => {
      setFreshListIds((prev) => {
        const next = new Set(prev);
        for (const id of visible) next.delete(id);
        return next;
      });
      setFreshIds((prev) => {
        const next = new Set(prev);
        for (const item of items) {
          if (visible.includes(item.list_id)) next.delete(item.id);
        }
        return next;
      });
    }, FRESH_HOLD_MS);

    return () => clearTimeout(timer);
  }, [activeGroup, freshListIds, lists, items]);

  const groups = useMemo(() => groupNames(lists), [lists]);

  // iOS often resumes a Home Screen app rather than restarting it, so the TV
  // icon could reopen on whichever pill was left showing. Coming back to it
  // after a while puts it back on TV. A short trip away (the camera, a photo
  // picker, a quick look at another app) leaves it where it was, so a photo
  // taken from Groceries doesn't land you somewhere else.
  useEffect(() => {
    if (!isTvApp()) return;
    const tvGroup = lists.find((l) => l.kind === "watch")?.group_name;
    if (!tvGroup) return;

    let hiddenAt: number | null = null;
    function onVisibility() {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
      } else if (hiddenAt !== null && Date.now() - hiddenAt > TV_RESET_AFTER_MS) {
        setActiveGroup(tvGroup!);
        hiddenAt = null;
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [lists]);
  const attachmentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of attachments) counts.set(a.item_id, (counts.get(a.item_id) ?? 0) + 1);
    return counts;
  }, [attachments]);
  const visibleLists = useMemo(
    () => listsInGroup(lists, activeGroup),
    [lists, activeGroup]
  );
  const moveTargets = useMemo(
    () => [...lists].sort((a, b) => a.position - b.position),
    [lists]
  );
  // Where the quick-add button sends things. On the TV pill that's Watching
  // now, found as the watch list whose ticked shows move on to Watched, so it
  // survives a rename. Everywhere else, the first real list on the pill.
  // Archives like Watched are never the place to add to.
  const quickAddList = useMemo(() => {
    const open = visibleLists.filter((l) => !l.is_archive);
    return (
      open.find((l) => l.kind === "watch" && l.done_to) ??
      open.find((l) => l.name.toLowerCase() === "watching now") ??
      open[0] ??
      null
    );
  }, [visibleLists]);
  const isWatchGroup = useMemo(
    () => visibleLists.some((l) => l.kind === "watch"),
    [visibleLists]
  );

  // The people worth a filter chip: anyone with a show of their own, plus
  // whoever is selected, so a remembered choice never vanishes from view.
  const watcherOptions = useMemo(() => {
    const inUse = new Set(
      items.map((i) => i.watcher).filter((w): w is string => Boolean(w))
    );
    if (watcherFilter !== ALL_SHOWS && watcherFilter !== TOGETHER) inUse.add(watcherFilter);
    const ordered = (household?.profiles ?? []).filter((p) => inUse.has(p));
    return [...ordered, ...[...inUse].filter((w) => !ordered.includes(w))];
  }, [items, household, watcherFilter]);

  function chooseWatcher(next: string) {
    setWatcherFilter(next);
    setPicks(null);
    try {
      window.localStorage.setItem(WATCHER_KEY, next);
    } catch {
      // Not worth failing over.
    }
  }

  /** Whether a show belongs under the TV filter that's selected. */
  function passesWatcher(item: Item) {
    if (onlyRecommended && !item.recommended) return false;
    if (watcherFilter === ALL_SHOWS) return true;
    if (watcherFilter === TOGETHER) return !item.watcher;
    return item.watcher === watcherFilter;
  }
  const verdict = useMemo(
    () => (isWatchGroup ? watchVerdict(watchQuery, items, lists) : null),
    [isWatchGroup, watchQuery, items, lists]
  );

  // The initials you set in settings, falling back to the email only until
  // you have set them.
  const myInitials = useMemo(() => {
    const me = members.find((m) => m.user_id === userId);
    if (me?.initials) return me.initials.toUpperCase();
    return userEmail ? initialsFromEmail(userEmail) : "?";
  }, [members, userId, userEmail]);

  const memberEmails = useMemo(
    () => (userId && userEmail ? { [userId]: userEmail } : {}),
    [userId, userEmail]
  );

  const freshGroupNames = useMemo(() => {
    const names = new Set<string>();
    for (const list of lists) {
      if (freshListIds.has(list.id)) names.add(list.group_name);
    }
    return names;
  }, [lists, freshListIds]);

  function toggleSort(list: List) {
    setSortDirs((prev) => {
      const next: Record<string, SortDirection> = {
        ...prev,
        [list.id]: (prev[list.id] ?? "newest") === "newest" ? "oldest" : "newest",
      };
      try {
        window.localStorage.setItem(SORT_KEY, JSON.stringify(next));
      } catch {
        // Not worth failing over.
      }
      return next;
    });
  }

  /** Switching pills resets the state that only makes sense on one screen. */
  function selectGroup(group: string) {
    setActiveGroup(group);
    setWatchQuery("");
    setPicks(null);
    setOpenArchives(new Set());
  }

  const searchHits = useMemo(() => {
    const query = globalQuery.trim().toLowerCase();
    if (query.length < 2) return null;
    return items
      .filter((i) => !i.archived_at && i.text.toLowerCase().includes(query))
      .slice(0, 25);
  }, [globalQuery, items]);

  const listById = useCallback(
    (id: string) => lists.find((l) => l.id === id) ?? null,
    [lists]
  );

  // ---------------------------------------------------------------- dictation

  function startRecognition() {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setError("Speech recognition isn't supported in this browser.");
      shouldRecordRef.current = false;
      setIsRecording(false);
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = "en-AU";

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      let transcript = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }

      const combined = dictationRef.current
        ? `${dictationRef.current} ${transcript}`
        : transcript;
      const { triggered, cleaned } = extractSubmitTrigger(combined.trim());

      dictationRef.current = cleaned;
      setDictation(cleaned);

      if (triggered && cleaned) {
        shouldRecordRef.current = false;
        recognitionRef.current?.stop();
        void (triggered === "direct"
          ? quickAddRef.current(cleaned)
          : captureRef.current(cleaned));
      }
    };

    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        shouldRecordRef.current = false;
        setError("Microphone access was denied.");
      }
    };

    recognition.onend = () => {
      if (shouldRecordRef.current) {
        // Safari and iOS end recognition after a short pause even with
        // continuous set, so restart until the user stops it themselves.
        startRecognition();
      } else {
        setIsRecording(false);
      }
    };

    recognitionRef.current = recognition;
    recognition.start();
    setIsRecording(true);
  }

  function toggleDictation() {
    if (isRecording) {
      shouldRecordRef.current = false;
      recognitionRef.current?.stop();
      return;
    }
    shouldRecordRef.current = true;
    startRecognition();
  }

  // ------------------------------------------------------------------ capture

  function speak(text: string) {
    if (!("speechSynthesis" in window)) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = () => setIsReading(false);
    utterance.onerror = () => setIsReading(false);
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
    setIsReading(true);
  }

  async function handleCapture(textOverride?: string) {
    const text = (textOverride ?? dictation).trim();
    if (!text) return;

    // The handful of commands worth recognising here run without touching the
    // network at all, which is what makes ticking things off work in a
    // supermarket with one bar of signal — and instantly everywhere else.
    const local = matchLocalCommand(text, { items, lists, groups });
    if (local) {
      setError(null);
      setReceipt(null);
      setAnswer(null);
      setVia(null);
      setDictation("");
      dictationRef.current = "";

      if (local.type === "tick") {
        setInfoMessage(`Ticked off ${local.item.text}.`);
        await toggleDone(local.item);
      } else if (local.type === "switch") {
        setInfoMessage(null);
        selectGroup(local.group);
      } else {
        const targets = local.group
          ? listsInGroup(lists, local.group)
          : visibleLists;
        setInfoMessage(null);
        readLists(targets);
      }
      return;
    }

    setIsThinking(true);
    setError(null);
    setInfoMessage(null);
    setReceipt(null);
    setAnswer(null);
    setVia(null);

    try {
      const res = await fetch("/api/capture", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The phone's own date: the server runs on UTC, which is still
        // yesterday in Perth until 8am.
        body: JSON.stringify({
          text,
          activeGroup: activeGroupRef.current,
          today: localDateKey(),
        }),
      });
      const data = await res.json();
      if (data.via) setVia(data.via);
      if (!res.ok) throw new Error(data.error ?? "Could not read that");

      if (data.intent === "ask") {
        setAnswer(data.answer);
        speak(data.answer);
      } else if (data.intent === "add") {
        // A to-do with no day said is for today, the same as a direct add,
        // rather than parked under Whenever. Only lists sorted by due day.
        const today = localDateKey();
        await applyAdd(
          (data.items as NewItem[]).map((item) =>
            !item.due_on && listById(item.list_id)?.group_by === "due"
              ? { ...item, due_on: today }
              : item
          )
        );
      } else if (data.intent === "update") {
        await applyUpdate(data.updates);
      } else if (data.intent === "do") {
        await applyAction(data.action);
      }

      // Only ever attached to what's added from the box it filled.
      setListPhoto(null);
      setDictation("");
      dictationRef.current = "";
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsThinking(false);
    }
  }

  /**
   * Adds what's typed straight to the list on screen, without asking Claude.
   *
   * Instant and free, for when you already know where it goes. Commas and new
   * lines split it into separate items; "fish and chips" stays one. Nothing is
   * interpreted, so no due days, quantities or services — but a grocery that's
   * been bought before goes back into the aisle it was in last time.
   */
  async function handleQuickAdd(textOverride?: string) {
    const list = quickAddList;
    const texts = (textOverride ?? dictation)
      .split(/[\n,;]+/)
      .map((t) => t.trim().replace(/[.!?]+$/, "").trim())
      .filter(Boolean);
    if (!list || texts.length === 0) return;

    if (isRecording) {
      shouldRecordRef.current = false;
      recognitionRef.current?.stop();
    }

    setIsThinking(true);
    setError(null);
    setInfoMessage(null);
    setReceipt(null);
    setAnswer(null);
    setVia(null);

    try {
      const aisles = new Map<string, string>();
      if (list.group_by === "aisle") {
        // Open items first, then history overwriting nothing, so the aisle
        // on screen wins over an older one.
        const remember = (text: string, aisle: string | null) => {
          const key = text.trim().toLowerCase();
          if (aisle && !aisles.has(key)) aisles.set(key, aisle);
        };
        for (const i of items) if (i.list_id === list.id) remember(i.text, i.aisle);
        const { data } = await supabase
          .from("items")
          .select("text, aisle")
          .eq("list_id", list.id)
          .not("aisle", "is", null)
          .order("created_at", { ascending: false })
          .limit(500);
        for (const row of data ?? []) remember(row.text, row.aisle);
      }

      await applyAdd(
        texts.map((text) => ({
          // Added while looking at one person's shows, it's one of theirs.
          ...(list.kind === "watch" && watcherFilter !== ALL_SHOWS && watcherFilter !== TOGETHER
            ? { watcher: watcherFilter }
            : {}),
          text,
          list_id: list.id,
          qty: null,
          aisle: aisles.get(text.toLowerCase()) ?? null,
          service: null,
          progress: null,
          profile: null,
          suggested_by: null,
          // A to-do added straight to the list is for today; leaving it
          // undated parked it under Whenever, to be moved by hand every time.
          // Only lists sorted by due day get one: groceries and shows don't.
          due_on: list.group_by === "due" ? localDateKey() : null,
        }))
      );

      setDictation("");
      dictationRef.current = "";
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsThinking(false);
    }
  }

  async function applyAdd(newItems: NewItem[]) {
    if (!userId) throw new Error("Not signed in");

    const { data: inserted, error: insertError } = await supabase
      .from("items")
      .insert(newItems.map((item) => ({ ...item, created_by: userId })))
      .select();

    if (insertError) throw insertError;
    const rows = inserted ?? [];
    if (rows.length === 0) return;

    setItems((prev) => [...prev, ...rows]);
    setFreshIds((prev) => new Set([...prev, ...rows.map((r) => r.id)]));
    setFreshListIds((prev) => new Set([...prev, ...rows.map((r) => r.list_id)]));

    // Everything read from a photographed list keeps the photo, stored once
    // and shared by all of them. The items are already saved, so a failed
    // upload is worth saying but not worth undoing them over.
    let photoPaths: string[] = [];
    if (listPhoto && household) {
      const photo = listPhoto;
      setListPhoto(null);
      try {
        const added = await attachFile(supabase, household.id, rows.map((r) => r.id), photo);
        photoPaths = added.map((a) => a.path);
        setAttachments((prev) => [...prev, ...added]);
      } catch (err) {
        setError(
          `Added, but couldn't attach the photo: ${
            err instanceof Error ? err.message : "something went wrong"
          }`
        );
      }
    }

    // The receipt is what makes auto-routing safe: it says where everything
    // went, jumps you there, and puts it all back in one tap.
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.list_id, (counts.get(row.list_id) ?? 0) + 1);

    const jumps = [...counts.entries()].map(([listId, n]) => {
      const list = listById(listId);
      return {
        group: list?.group_name ?? "",
        label: `${n} → ${list?.name ?? "a list"}`,
      };
    });

    setReceipt({
      message: rows.length === 1 ? "Added" : `Added ${rows.length}`,
      jumps,
      undo: async () => {
        const ids = rows.map((r) => r.id);
        const { error: deleteError } = await supabase.from("items").delete().in("id", ids);
        if (deleteError) {
          setError(deleteError.message);
          return;
        }
        setItems((prev) => prev.filter((i) => !ids.includes(i.id)));
        setAttachments((prev) => prev.filter((a) => !ids.includes(a.item_id)));
        await removeFiles(supabase, photoPaths);
        setReceipt(null);
      },
    });
  }

  async function applyUpdate(updates: ItemUpdate[]) {
    const before = await saveUpdates(updates);
    if (before.size === 0) {
      setError("Could not tell which item that was about.");
      return;
    }
    // Where a move sent things, so the receipt says so and jumps there.
    const moved = updates.find(
      (u) => u.list_id && before.get(u.item_id)?.list_id !== u.list_id
    );
    showUpdateReceipt(before, moved?.list_id);
  }

  /** Saves each update, returning every changed item as it was before. */
  async function saveUpdates(updates: ItemUpdate[]) {
    const before = new Map<string, Item>();

    for (let update of updates) {
      const existing = items.find((i) => i.id === update.item_id);
      if (!existing) continue;
      before.set(existing.id, existing);

      // Only fields Claude actually filled in are touched; the rest stay put.
      const patch: Partial<Item> = {};
      if (update.text) patch.text = update.text;
      if (update.qty) patch.qty = update.qty;
      if (update.service) patch.service = update.service;
      if (update.progress) patch.progress = update.progress;
      if (update.profile) patch.profile = update.profile;
      if (update.airs_on !== undefined) patch.airs_on = update.airs_on;
      if (update.latest_episode !== undefined) patch.latest_episode = update.latest_episode;
      if (update.all_released !== undefined) patch.all_released = update.all_released;
      if (update.release_checked_at !== undefined) {
        patch.release_checked_at = update.release_checked_at;
      }
      if (update.due_on !== undefined) patch.due_on = update.due_on;
      if (update.watcher !== undefined) patch.watcher = update.watcher;
      if (update.recommended !== undefined) patch.recommended = update.recommended;
      if (update.recommend_note !== undefined) patch.recommend_note = update.recommend_note;

      // Moving list works like the move button: arriving on an archive ticks
      // it off, leaving one un-ticks it, unless the update says otherwise.
      if (update.list_id && update.list_id !== existing.list_id) {
        const target = listById(update.list_id);
        const source = listById(existing.list_id);
        if (target) {
          patch.list_id = target.id;
          if (update.done === null) {
            if (target.is_archive && !existing.done) update = { ...update, done: true };
            else if (source?.is_archive && !target.is_archive && existing.done) {
              update = { ...update, done: false };
            }
          }
          // Nothing on Didn't like stays recommended.
          if (!canRecommend(target) && (patch.recommended ?? existing.recommended)) {
            patch.recommended = false;
          }
        }
      }
      if (update.done !== null) {
        patch.done = update.done;
        patch.done_at = update.done ? new Date().toISOString() : null;
        patch.done_by = update.done ? userId : null;
      }

      const { error: updateError } = await supabase
        .from("items")
        .update(patch)
        .eq("id", existing.id);

      if (updateError) throw updateError;

      setItems((prev) =>
        prev.map((i) => (i.id === existing.id ? { ...i, ...patch } : i))
      );
      setFreshIds((prev) => new Set(prev).add(existing.id));
      setFreshListIds((prev) => new Set(prev).add(patch.list_id ?? existing.list_id));
    }

    return before;
  }

  /** "Updated ..." with one undo that puts every item in `before` back. */
  function showUpdateReceipt(before: Map<string, Item>, movedTo?: string) {
    const first = [...before.values()][0];
    const list = listById(movedTo ?? first.list_id);
    const names = [...before.values()].map((i) => i.text).join(", ");

    setReceipt({
      message: movedTo && list ? `Moved ${names} to ${list.name}` : `Updated ${names}`,
      jumps: list ? [{ group: list.group_name, label: `Go to ${list.name}` }] : [],
      undo: async () => {
        for (const original of before.values()) {
          await supabase
            .from("items")
            .update({
              text: original.text,
              qty: original.qty,
              service: original.service,
              progress: original.progress,
              profile: original.profile,
              // Undefined until migration 0008 adds the column; sending it
              // then would fail the whole undo.
              ...(original.airs_on !== undefined ? { airs_on: original.airs_on } : {}),
              // Same for migration 0009's columns.
              ...(original.latest_episode !== undefined
                ? {
                    latest_episode: original.latest_episode,
                    all_released: original.all_released,
                  }
                : {}),
              // And migration 0014's.
              ...(original.watcher !== undefined ? { watcher: original.watcher } : {}),
              // And migration 0015's.
              ...(original.recommended !== undefined
                ? {
                    recommended: original.recommended,
                    recommend_note: original.recommend_note ?? null,
                  }
                : {}),
              // Undoing a lookup makes the show due for another one.
              ...(original.release_checked_at !== undefined
                ? { release_checked_at: original.release_checked_at }
                : {}),
              list_id: original.list_id,
              done: original.done,
              done_at: original.done_at,
              done_by: original.done_by,
            })
            .eq("id", original.id);
        }
        setItems((prev) =>
          prev.map((i) => (before.has(i.id) ? before.get(i.id)! : i))
        );
        setReceipt(null);
      },
    });
  }

  async function applyAction(action: {
    type: "read_aloud" | "email" | "clear_bought" | "none";
    list_ids: string[];
    needs_confirmation: boolean;
  }) {
    const targets = (
      action.list_ids.length > 0
        ? (action.list_ids.map(listById).filter(Boolean) as List[])
        : visibleLists
    ).filter((l) => !l.is_archive);

    if (action.type === "read_aloud") {
      readLists(targets);
      return;
    }

    if (action.type === "email") {
      if (
        action.needs_confirmation &&
        !window.confirm(`Email ${targets.map((l) => l.name).join(" and ")}?`)
      ) {
        return;
      }
      await emailLists(targets);
      return;
    }

    if (action.type === "clear_bought") {
      // Always asks, however confident the request sounded. Clearing a shop is
      // a reasonable thing to say out loud and a terrible thing to get wrong.
      for (const list of targets.filter((l) => l.auto_clear)) {
        await clearBought(list);
      }
      return;
    }

    setInfoMessage("That one isn't wired up yet.");
  }

  // Voice submissions go through this, so they always run the current handler.
  useEffect(() => {
    captureRef.current = async (text: string) => {
      await handleCapture(text);
    };
    quickAddRef.current = async (text: string) => {
      await handleQuickAdd(text);
    };
  });

  // -------------------------------------------------------------- item actions

  function holdSettling(id: string) {
    clearTimeout(settleTimers.current.get(id));
    setSettlingIds((prev) => new Set(prev).add(id));
    settleTimers.current.set(
      id,
      setTimeout(() => {
        settleTimers.current.delete(id);
        setSettlingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, COMPLETED_HOLD_MS)
    );
  }

  function releaseSettling(id: string) {
    clearTimeout(settleTimers.current.get(id));
    settleTimers.current.delete(id);
    setSettlingIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  async function toggleDone(item: Item) {
    const done = !item.done;
    const list = listById(item.list_id);

    // A list can say where a ticked item goes: finishing a show files it under
    // Watched. Un-ticking walks it back to whichever list sent it there.
    const sentBy = lists.find((l) => l.done_to === item.list_id);
    const destination = done ? (list?.done_to ?? null) : (sentBy?.id ?? null);

    const patch = {
      done,
      done_at: done ? new Date().toISOString() : null,
      done_by: done ? userId : null,
      ...(destination ? { list_id: destination } : {}),
    };

    // Flip locally first so the tick responds on the tap. The round trip runs
    // behind it and only surfaces if it fails.
    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));
    if (done) holdSettling(item.id);
    else releaseSettling(item.id);

    const { error: updateError } = await supabase
      .from("items")
      .update(patch)
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
      releaseSettling(item.id);
      return;
    }

    // A ticked show leaves the screen entirely when it files itself under
    // Watched, so say where it went rather than letting it just vanish.
    if (destination) {
      const target = listById(destination);
      if (target) setInfoMessage(`Filed under ${target.name}.`);
    }
  }

  async function editItem(item: Item, patch: Partial<Item>) {
    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));

    const { error: updateError } = await supabase
      .from("items")
      .update(patch)
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
    }
  }

  async function deleteItem(item: Item) {
    const files = attachments.filter((a) => a.item_id === item.id);
    const note = files.length
      ? ` Its ${files.length === 1 ? "attachment goes" : `${files.length} attachments go`} too.`
      : "";
    if (!window.confirm(`Delete "${item.text}"?${note}`)) return;
    const { error: deleteError } = await supabase.from("items").delete().eq("id", item.id);
    if (deleteError) {
      setError(deleteError.message);
      return;
    }
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    // The rows went with the item; the files themselves have to be removed
    // separately. A photo another item still uses is kept by the database.
    setAttachments((prev) => prev.filter((a) => a.item_id !== item.id));
    await removeFiles(supabase, files.map((f) => f.path));
  }

  async function moveItem(item: Item, listId: string) {
    const target = listById(listId);
    if (!target) return;

    // An archive means finished, so arriving there ticks an item off and
    // leaving it un-ticks. Otherwise a show dragged out of Watched sits in
    // its new list looking like something still to do.
    const source = listById(item.list_id);
    const patch: Partial<Item> = { list_id: listId };
    if (target.is_archive && !item.done) {
      patch.done = true;
      patch.done_at = new Date().toISOString();
      patch.done_by = userId;
    } else if (source?.is_archive && !target.is_archive && item.done) {
      patch.done = false;
      patch.done_at = null;
      patch.done_by = null;
    }

    const { error: updateError } = await supabase
      .from("items")
      .update(patch)
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      return;
    }

    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));
    setInfoMessage(`Moved to ${target.name}.`);
  }

  async function promoteItem(item: Item) {
    const list = listById(item.list_id);
    if (!list?.promote_to) return;

    const patch = {
      list_id: list.promote_to,
      // Something being started needs a place to record where you are up to.
      progress: item.progress ?? "S1 E1",
    };

    const { error: updateError } = await supabase
      .from("items")
      .update(patch)
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      return;
    }

    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...patch } : i)));
    const target = listById(list.promote_to);
    if (target) setInfoMessage(`Moved to ${target.name}.`);
  }

  async function bumpItemEpisode(item: Item) {
    const progress = bumpEpisode(item.progress);
    if (progress === item.progress) return;

    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, progress } : i)));

    const { error: updateError } = await supabase
      .from("items")
      .update({ progress })
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
    }
  }

  async function setItemService(item: Item, service: string) {
    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, service } : i)));

    const { error: updateError } = await supabase
      .from("items")
      .update({ service })
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
    }
  }

  async function pickSomething() {
    setIsPicking(true);
    setError(null);
    setPicks(null);

    try {
      const res = await fetch("/api/pick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          listIds: visibleLists.filter((l) => !l.is_archive).map((l) => l.id),
          // All shows and Together both mean a night in together.
          watcher:
            watcherFilter === ALL_SHOWS || watcherFilter === TOGETHER ? null : watcherFilter,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not pick anything");
      setPicks(data.picks);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsPicking(false);
    }
  }

  /**
   * Looks up which weekday each show's new episodes come out. The server only
   * reports what it found; the change goes through applyUpdate so it gets the
   * same receipt and undo as anything said into the capture box.
   */
  async function findReleaseDays() {
    setIsFindingDays(true);
    setFindProgress(null);
    setError(null);
    setInfoMessage(null);

    // Every show that's due is looked up in batches, and each batch is saved
    // as soon as it comes back. If one batch fails or times out, the ones
    // before it stay saved and stamped, so the next tap carries on from there.
    const attempted: string[] = [];
    const before = new Map<string, Item>();
    const allOut: string[] = [];
    const unsure: string[] = [];
    const foundService: string[] = [];
    let checked = 0;
    let total = 0;
    let upToDate = 0;
    let stoppedBy: string | null = null;

    try {
      for (let batch = 0; batch < 50; batch++) {
        let data: {
          results: ReleaseResult[];
          upToDate: number;
          remaining: number;
          error?: string;
        };
        try {
          const res = await fetch("/api/release-days", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ exclude: attempted }),
          });
          // A timeout comes back as a 504 page rather than JSON.
          data = await res.json().catch(() => ({ error: `It timed out (${res.status}).` }));
          if (!res.ok) throw new Error(data.error ?? "Could not look those up.");
        } catch (err) {
          // The server's own messages end in "Try again.", which the message
          // below already says.
          const reason = (err instanceof Error ? err.message : "It stopped.")
            .replace(/\s*Try again\.?$/i, "")
            .replace(/\.$/, "");
          if (batch === 0) {
            throw new Error(`Couldn\u2019t check any shows: ${reason}. Tap Find release days to try again.`);
          }
          stoppedBy = reason;
          break;
        }

        if (batch === 0) {
          upToDate = data.upToDate ?? 0;
          total = data.results.length + (data.remaining ?? 0);
        }
        if (data.results.length === 0) break;

        const { updates, stamped } = releaseUpdatesFor(data.results);
        attempted.push(...data.results.map((r) => r.item_id));

        const saved = await saveUpdates(updates);
        for (const [id, item] of saved) before.set(id, item);

        // Shows that were checked but needed no change still get their stamp,
        // outside the undo: nothing about them changed to put back.
        const updatedIds = new Set(updates.map((u) => u.item_id));
        const unchanged = stamped.filter((id) => !updatedIds.has(id));
        if (unchanged.length > 0) {
          const checkedAt = new Date().toISOString();
          const { error: stampError } = await supabase
            .from("items")
            .update({ release_checked_at: checkedAt })
            .in("id", unchanged);
          if (!stampError) {
            setItems((prev) =>
              prev.map((i) =>
                unchanged.includes(i.id) ? { ...i, release_checked_at: checkedAt } : i
              )
            );
          }
        }

        const named = (status: string) =>
          data.results.filter((r) => r.status === status).map((r) => r.text);
        allOut.push(...named("all_released"));
        unsure.push(...named("unknown"));
        foundService.push(
          ...updates
            .filter((u) => u.service)
            .map((u) => `${data.results.find((r) => r.item_id === u.item_id)?.text} (${u.service})`)
        );

        checked += data.results.length;
        setFindProgress(`Checked ${checked} of ${total}...`);
        if (data.remaining === 0) break;
      }

      if (before.size > 0) showUpdateReceipt(before);

      if (total === 0) {
        setInfoMessage(
          `Nothing to look up: all ${upToDate} show${upToDate === 1 ? " is" : "s are"} ` +
            "up to date until their next release day."
        );
        return;
      }

      const left = total - checked;
      setInfoMessage(
        [
          stoppedBy
            ? `Stopped after checking ${checked} of ${total} show${total === 1 ? "" : "s"} ` +
              `(${stoppedBy}). Tap Find release days again to check the other ${left}.`
            : `Checked ${checked} show${checked === 1 ? "" : "s"}` +
              (upToDate > 0 ? ` (${upToDate} already up to date).` : "."),
          before.size > 0 ? `Updated ${before.size}.` : "Nothing had changed.",
          allOut.length > 0 ? `Whole season out: ${allOut.join(", ")}.` : "",
          foundService.length > 0 ? `Found where to watch: ${foundService.join(", ")}.` : "",
          unsure.length > 0 ? `Couldn\u2019t confirm: ${unsure.join(", ")}.` : "",
        ]
          .filter(Boolean)
          .join(" ")
      );
    } catch (err) {
      if (before.size > 0) showUpdateReceipt(before);
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsFindingDays(false);
      setFindProgress(null);
    }
  }

  /**
   * Turns one batch of lookups into updates. Only fields that actually change
   * are sent, and an episode it couldn't confirm keeps whatever was there.
   * Every show looked up is also stamped, so it isn't searched again until its
   * details could have changed.
   */
  function releaseUpdatesFor(results: ReleaseResult[]) {
    const checkedAt = new Date().toISOString();
    const stamped: string[] = [];
    const updates: ItemUpdate[] = [];

    for (const result of results) {
      const current = items.find((i) => i.id === result.item_id);
      if (!current) continue;
      // Undefined means migration 0010 isn't in yet, and sending the column
      // would fail the whole save.
      const canStamp = current.release_checked_at !== undefined;
      if (canStamp) stamped.push(current.id);
      // A missing service can be found even when the schedule can't.
      const service = !current.service && result.service ? result.service : null;
      if (result.status === "unknown" && !service) continue;

      const update: ItemUpdate = {
        item_id: result.item_id,
        text: null,
        qty: null,
        service,
        progress: null,
        profile: null,
        due_on: current.due_on,
        ...(canStamp ? { release_checked_at: checkedAt } : {}),
        done: null,
      };
      if (result.status === "unknown") {
        updates.push(update);
        continue;
      }
      if ((current.airs_on ?? null) !== result.airs_on) update.airs_on = result.airs_on;
      if ((current.all_released ?? false) !== result.all_released) {
        update.all_released = result.all_released;
      }
      const latest = result.status === "not_out" ? null : result.latest_episode;
      if ((latest || result.status === "not_out") && (current.latest_episode ?? null) !== latest) {
        update.latest_episode = latest;
      }
      if (
        service ||
        update.airs_on !== undefined ||
        update.all_released !== undefined ||
        update.latest_episode !== undefined
      ) {
        updates.push(update);
      }
    }

    return { updates, stamped };
  }

  /**
   * A shopping list is a session, not a record. Without this, every week's shop
   * stacks up until you are scrolling past hundreds of ticked items to find
   * this week's. It archives rather than deletes, because that history is what
   * "the usuals" below is learned from.
   */
  async function clearBought(list: List) {
    const bought = items.filter((i) => i.list_id === list.id && i.done);
    if (bought.length === 0) return;
    if (!window.confirm(`Clear ${bought.length} bought from ${list.name}?`)) return;

    const ids = bought.map((i) => i.id);
    const { error: updateError } = await supabase
      .from("items")
      .update({ archived_at: new Date().toISOString() })
      .in("id", ids);

    if (updateError) {
      setError(updateError.message);
      return;
    }

    setItems((prev) => prev.filter((i) => !ids.includes(i.id)));
    setInfoMessage(`Cleared ${bought.length}. Ready for next week.`);
  }

  /**
   * What you buy most weeks, worked out from what you have cleared before
   * rather than a list you keep by hand. Entirely local: no API call, no cost.
   */
  async function addUsuals(list: List) {
    setError(null);
    setInfoMessage(null);

    const { data, error: historyError } = await supabase
      .from("items")
      .select("text, qty, aisle")
      .eq("list_id", list.id)
      .not("archived_at", "is", null)
      .order("archived_at", { ascending: false })
      .limit(500);

    if (historyError) {
      setError(historyError.message);
      return;
    }

    const history = data ?? [];
    const alreadyHere = new Set(
      items
        .filter((i) => i.list_id === list.id && !i.done)
        .map((i) => i.text.trim().toLowerCase())
    );

    // Counted case-insensitively, keeping the spelling used most recently.
    const seen = new Map<
      string,
      { text: string; qty: string | null; aisle: string | null; count: number }
    >();
    for (const row of history) {
      const key = row.text.trim().toLowerCase();
      if (!key || alreadyHere.has(key)) continue;
      const existing = seen.get(key);
      if (existing) existing.count += 1;
      else seen.set(key, { text: row.text, qty: row.qty, aisle: row.aisle, count: 1 });
    }

    // Twice is the threshold: bought once is a one-off, not a usual.
    const usuals = [...seen.values()]
      .filter((u) => u.count >= 2)
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);

    if (usuals.length === 0) {
      setInfoMessage(
        "Not enough history yet. After a few shops this fills itself in."
      );
      return;
    }

    const { data: inserted, error: insertError } = await supabase
      .from("items")
      .insert(
        usuals.map((u) => ({
          list_id: list.id,
          text: u.text,
          qty: u.qty,
          aisle: u.aisle,
          created_by: userId,
        }))
      )
      .select();

    if (insertError) {
      setError(insertError.message);
      return;
    }

    const rows = inserted ?? [];
    setItems((prev) => [...prev, ...rows]);
    setFreshIds((prev) => new Set([...prev, ...rows.map((r) => r.id)]));
    setFreshListIds((prev) => new Set(prev).add(list.id));
    setInfoMessage(`Added ${rows.length} you usually buy.`);
  }

  async function setDue(item: Item, due_on: string | null) {
    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, due_on } : i)));

    const { error: updateError } = await supabase
      .from("items")
      .update({ due_on })
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
    }
  }

  /**
   * Out of the list and out of the count until 5am tomorrow. Not done, not
   * deleted, and counted at the bottom of the list so nothing quietly vanishes.
   */
  async function snoozeItem(item: Item) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(5, 0, 0, 0);
    const hidden_until = tomorrow.toISOString();

    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, hidden_until } : i)));
    setInfoMessage(`Snoozed ${item.text} until tomorrow.`);

    const { error: updateError } = await supabase
      .from("items")
      .update({ hidden_until })
      .eq("id", item.id);

    if (updateError) {
      setError(updateError.message);
      setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
    }
  }

  async function wakeItem(item: Item) {
    setItems((prev) =>
      prev.map((i) => (i.id === item.id ? { ...i, hidden_until: null } : i))
    );
    const { error: updateError } = await supabase
      .from("items")
      .update({ hidden_until: null })
      .eq("id", item.id);
    if (updateError) setError(updateError.message);
  }

  /** Reads a photographed list straight into the capture box for review. */
  async function readPhoto(file: File) {
    setIsReadingPhoto(true);
    setError(null);

    try {
      // Shrunk first: the server only takes a few MB, and a phone photo of a
      // list is often more than that straight off the camera.
      const photo = await shrinkPhoto(file);
      const body = new FormData();
      body.append("photo", photo);
      const res = await fetch("/api/read-photo", { method: "POST", body });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not read that photo");

      // Deliberately lands in the box rather than straight onto a list: a
      // photo of someone's handwriting is the least reliable input here, so
      // it gets a look before it becomes rows.
      const text = data.text as string;
      dictationRef.current = text;
      setDictation(text);
      setListPhoto(photo);
      setInfoMessage("Read from the photo. Check it, then press Go.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsReadingPhoto(false);
    }
  }

  // --------------------------------------------------------- where we're up to

  /** Shows on the TV lists that are still being watched or waiting. */
  function openShows() {
    const ids = new Set(
      lists.filter((l) => l.kind === "watch" && !l.is_archive).map((l) => l.id)
    );
    return items.filter((i) => ids.has(i.list_id) && !i.done && !i.archived_at);
  }

  /**
   * Saves where each show is up to, through the same path as a spoken update
   * so it gets a receipt and undo. Never winds a show back, and says what it
   * skipped and why rather than leaving it to be noticed.
   */
  async function applyProgress(
    found: { item_id: string; progress: string }[],
    notes: string[]
  ) {
    const updates = [];
    const behind: string[] = [];
    for (const f of found) {
      const item = items.find((i) => i.id === f.item_id);
      if (!item) continue;
      const was = parseEpisode(item.progress);
      const now = parseEpisode(f.progress);
      if (was && now && was.season === now.season && was.episode === now.episode) continue;
      if (!isAhead(item.progress, f.progress)) {
        behind.push(`${item.text} (${item.progress})`);
        continue;
      }
      updates.push(progressUpdate(item.id, f.progress));
    }

    if (updates.length > 0) await applyUpdate(updates);

    const said = [
      updates.length === 0 && found.length > 0 ? "Everything was already up to date." : "",
      behind.length
        ? `Left alone, as the list is further along: ${behind.join(", ")}.`
        : "",
      ...notes,
    ].filter(Boolean);
    setInfoMessage(said.length ? said.join(" ") : null);
  }

  async function readProgressPhoto(file: File) {
    setIsReadingProgress(true);
    setError(null);
    setInfoMessage(null);
    setReceipt(null);
    setVia(null);

    try {
      const photo = await shrinkPhoto(file);
      const body = new FormData();
      body.append("photo", photo);
      const res = await fetch("/api/read-progress", { method: "POST", body });
      const data = await res.json();
      if (data.via) setVia(data.via);
      if (!res.ok) throw new Error(data.error ?? "Could not read that photo");

      const shows = data.shows as { item_id: string; season: number; episode: number }[];
      const extra = data.not_on_lists as string[];
      const notes = [
        shows.length === 0
          ? "Couldn't match any shows with an episode showing to your lists."
          : "",
        extra.length ? `Also on screen but not on your lists: ${extra.join(", ")}.` : "",
      ];
      await applyProgress(
        shows.map((s) => ({ item_id: s.item_id, progress: formatEpisode(s.season, s.episode) })),
        notes
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsReadingProgress(false);
    }
  }

  async function importNetflix(file: File) {
    setIsImportingNetflix(true);
    setError(null);
    setInfoMessage(null);
    setReceipt(null);
    setVia(null);

    try {
      const history = latestByShow(await file.text());
      if (history.length === 0) throw new Error("No viewing history in that file.");

      const { matched, unmatched } = matchHistory(history, openShows());
      const found: { item_id: string; progress: string }[] = [];
      const ask: { key: string; show: string; seasonLabel: string; episodeTitle: string }[] = [];

      for (const { item, latest } of matched) {
        if (latest.season && latest.episode) {
          found.push({ item_id: item.id, progress: formatEpisode(latest.season, latest.episode) });
        } else if (latest.episodeTitle) {
          ask.push({
            key: item.id,
            show: latest.show,
            seasonLabel: latest.seasonLabel,
            episodeTitle: latest.episodeTitle,
          });
        }
      }

      // Only titles the file didn't number need Claude; often that's none.
      let unplaced = 0;
      if (ask.length > 0) {
        const res = await fetch("/api/netflix-episodes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lines: ask }),
        });
        const data = await res.json();
        if (data.via) setVia(data.via);
        if (!res.ok) throw new Error(data.error ?? "Could not work out the episodes");
        const episodes = data.episodes as { key: string; season: number; episode: number }[];
        for (const e of episodes) {
          found.push({ item_id: e.key, progress: formatEpisode(e.season, e.episode) });
        }
        unplaced = ask.length - episodes.length;
      }

      // On a list with a Start watching button, so not marked as started yet.
      const waiting = matched
        .map(({ item }) => item)
        .filter((item) => listById(item.list_id)?.promote_to);
      const started = waiting.map((item) => item.text);
      const notOnLists = unmatched
        .filter((u) => u.seasonLabel)
        .slice(0, 8)
        .map((u) => u.show);

      await applyProgress(found, [
        matched.length === 0 ? "None of your Netflix history matched a show on your lists." : "",
        unplaced
          ? `Couldn't be sure of the episode for ${unplaced} show${unplaced === 1 ? "" : "s"}, so left ${unplaced === 1 ? "it" : "them"} alone.`
          : "",
        started.length
          ? `Started but still on ${listById(waiting[0].list_id)?.name ?? "the waiting list"}: ${started.join(", ")}.`
          : "",
        notOnLists.length
          ? `Recently watched but not on your lists: ${notOnLists.join(", ")}.`
          : "",
      ]);
      setShowNetflixHelp(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsImportingNetflix(false);
    }
  }

  // ----------------------------------------------------------- read and email

  function readLists(targets: List[]) {
    if (!("speechSynthesis" in window)) {
      setError("Reading aloud isn't supported in this browser.");
      return;
    }

    if (isReading) {
      window.speechSynthesis.cancel();
      setIsReading(false);
      return;
    }

    const parts: string[] = [];
    // An archive is a record, not a list of things to do. Relying on its items
    // being marked done was fragile: anything moved in without being ticked
    // got read out, and Watched only grows.
    for (const list of targets.filter((l) => !l.is_archive)) {
      const open = items.filter(
        (i) => i.list_id === list.id && !i.done && !isSnoozed(i)
      );
      if (open.length === 0) continue;
      parts.push(`${list.name}: ${open.map((i) => i.text).join(". ")}.`);
    }

    speak(parts.length === 0 ? "Nothing open on that list." : parts.join(" "));
  }

  const shareOptions = useMemo(
    () => shareChoices({ lists, items, activeGroup, watchers: watcherOptions }),
    [lists, items, activeGroup, watcherOptions]
  );
  const shareChoice = shareOptions.find((c) => c.key === shareKey) ?? shareOptions[0];

  async function openShare() {
    setShareKey("pill");
    setShareTo("me");
    setShareOpen(true);
    // Who else can be emailed. Row-level security keeps it to this household.
    const { data } = await supabase.rpc("household_member_emails");
    setHouseholdEmails(
      ((data ?? []) as { user_id: string; email: string }[]).filter(
        (m) => m.user_id !== userId && m.email
      )
    );
  }

  /** Sends what's chosen in the Share sheet, by email or the share menu. */
  async function sendShare() {
    const choice = shareChoice;
    if (!choice || choice.items.length === 0) return;

    if (shareTo === "share") {
      const text = shareText(choice);
      try {
        if (navigator.share) {
          await navigator.share({ title: choice.title, text });
        } else {
          await navigator.clipboard.writeText(text);
          setInfoMessage("Copied. Paste it into a message.");
        }
        setShareOpen(false);
      } catch (err) {
        // Closing the share menu without picking anything isn't an error.
        if (err instanceof Error && err.name === "AbortError") return;
        setError("Couldn't open the share menu.");
      }
      return;
    }

    setIsEmailing(true);
    setError(null);
    setInfoMessage(null);
    try {
      const res = await fetch("/api/email-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemIds: choice.items.map((i) => i.id),
          title: choice.title,
          recommended: choice.recommended,
          to: shareTo === "me" ? null : shareTo,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to send email");
      const who = householdEmails.find((m) => m.user_id === shareTo);
      setInfoMessage(who ? `Sent to ${who.email}.` : "Sent to your inbox.");
      setShareOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsEmailing(false);
    }
  }

  /** The ★ on a show. Turning it on asks why, which is optional. */
  async function toggleRecommend(item: Item) {
    if (item.recommended) {
      await editItem(item, { recommended: false });
      return;
    }
    await editItem(item, { recommended: true });
    setRecommendDraft(item.recommend_note ?? "");
    setRecommendingItem({ ...item, recommended: true });
  }

  async function emailLists(allTargets: List[]) {
    const targets = allTargets.filter((l) => !l.is_archive);
    if (targets.length === 0) {
      setInfoMessage("Nothing to send from an archive.");
      return;
    }

    setIsEmailing(true);
    setError(null);
    setInfoMessage(null);

    try {
      const res = await fetch("/api/email-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ listIds: targets.map((l) => l.id) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to send email");
      setInfoMessage("Sent to your inbox.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setIsEmailing(false);
    }
  }

  // ------------------------------------------------------------------ render

  function renderList(list: List, withHeading: boolean) {
    const mine = items.filter(
      (i) => i.list_id === list.id && (list.kind !== "watch" || passesWatcher(i))
    );

    // Most recommendations live on Watched, so the ★ filter opens archives.
    if (list.is_archive && !openArchives.has(list.id) && !onlyRecommended) {
      return (
        <div key={list.id} className="space-y-1.5">
          <div className="flex items-baseline gap-2 pt-2">
            <h2 className="text-base font-semibold text-slate-100">{list.name}</h2>
            <span className="text-xs text-slate-500">{mine.length} titles</span>
          </div>
          <button
            onClick={() => setOpenArchives((prev) => new Set(prev).add(list.id))}
            className="rounded-full border border-slate-700 bg-slate-900/60 px-3 py-1.5 text-xs text-slate-300"
          >
            {list.name === "Watched"
              ? "Show everything we have finished"
              : `Show ${list.name}`}
          </button>
        </div>
      );
    }
    const open = mine.filter(
      (i) => (!i.done || settlingIds.has(i.id)) && !isSnoozed(i)
    );
    const doneItems = mine.filter((i) => i.done && !settlingIds.has(i.id));
    const snoozed = mine.filter((i) => !i.done && isSnoozed(i));
    const wantDone = showDone[list.id] ?? list.show_done;
    const query = watchQuery.trim().toLowerCase();
    const matching = (rows: Item[]) =>
      query ? rows.filter((i) => i.text.toLowerCase().includes(query)) : rows;
    const pool = matching(list.is_archive ? mine : open);

    return (
      <div key={list.id} className="space-y-1.5">
        {withHeading && (
          <div className="flex items-baseline gap-2 pt-2">
            <h2 className="text-base font-semibold text-slate-100">{list.name}</h2>
            <span className="text-xs text-slate-500">
              {list.is_archive ? `${mine.length} titles` : `${open.length} open`}
            </span>
            {list.is_archive && (
              // Opening the archive was a one-way door: the only way back was
              // to leave the screen and come back.
              <button
                onClick={() =>
                  setOpenArchives((prev) => {
                    const next = new Set(prev);
                    next.delete(list.id);
                    return next;
                  })
                }
                className="ml-auto text-xs text-slate-400 underline"
              >
                Hide
              </button>
            )}
          </div>
        )}

        {pool.length === 0 ? (
          <p className="text-sm text-slate-400">
            {list.is_archive ? "Nothing here yet." : "All clear."}
          </p>
        ) : (
          groupItems(list, pool, household, sortDirs[list.id] ?? "newest").map((group) => (
            <div key={group.heading ?? "all"} className="space-y-1.5">
              {group.heading && (
                <p className="pt-2 text-xs uppercase tracking-wider text-slate-500">
                  {group.heading}
                </p>
              )}
              {group.items.map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  list={list}
                  isSettling={settlingIds.has(item.id)}
                  isFresh={freshIds.has(item.id)}
                  addedByInitials={initialsFor(item.created_by, members, memberEmails)}
                  doneByInitials={initialsFor(item.done_by, members, memberEmails)}
                  attachmentCount={attachmentCounts.get(item.id) ?? 0}
                  onToggleDone={toggleDone}
                  onRequestEdit={setEditingItem}
                  onDelete={deleteItem}
                  onRequestMove={setMovingItem}
                  onRequestService={setServicingItem}
                  onPromote={promoteItem}
                  profileInitials={item.profile ? profileInitials(item.profile, members) : null}
                  onBumpEpisode={bumpItemEpisode}
                  onRequestDue={setDuingItem}
                  onSnooze={snoozeItem}
                  onToggleRecommend={toggleRecommend}
                />
              ))}
            </div>
          ))
        )}

        {snoozed.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            {snoozed.length} snoozed
            {snoozed.map((item) => (
              <button
                key={item.id}
                onClick={() => void wakeItem(item)}
                className="rounded-full border border-slate-700 px-2 py-0.5 text-slate-400 hover:text-slate-200"
              >
                {item.text} &middot; wake
              </button>
            ))}
          </div>
        )}

        {list.group_by === "due" && pool.length > 1 && (
          <button
            onClick={() => toggleSort(list)}
            className="mt-1 flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900/60 px-3 py-1.5 text-xs text-slate-300"
          >
            {(sortDirs[list.id] ?? "newest") === "newest" ? (
              <ArrowDownWideNarrow className="h-3.5 w-3.5" />
            ) : (
              <ArrowUpNarrowWide className="h-3.5 w-3.5" />
            )}
            {(sortDirs[list.id] ?? "newest") === "newest"
              ? "Newest first"
              : "Oldest first"}
          </button>
        )}

        {list.auto_clear && (
          <button
            onClick={() => void addUsuals(list)}
            className="mt-1 flex items-center gap-2 rounded-full border border-blue-500/45 bg-blue-500/15 px-3 py-1.5 text-xs text-blue-100"
          >
            <Repeat className="h-3.5 w-3.5" />
            Add the usuals
          </button>
        )}

        {!list.is_archive && doneItems.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() =>
                setShowDone((prev) => ({ ...prev, [list.id]: !wantDone }))
              }
              className="mt-1 flex items-center gap-2 rounded-full border border-orange-500/40 bg-orange-500/10 px-3 py-1.5 text-xs text-orange-300"
            >
              <ListChecks className="h-3.5 w-3.5" />
              {wantDone ? "Hide" : "Show"} {doneItems.length}{" "}
              {list.auto_clear ? "bought" : "done"}
            </button>
            {list.auto_clear && (
              <button
                onClick={() => void clearBought(list)}
                className="mt-1 flex items-center gap-2 rounded-full border border-slate-600 bg-slate-800/60 px-3 py-1.5 text-xs text-slate-300"
              >
                <Eraser className="h-3.5 w-3.5" />
                Clear {doneItems.length} bought
              </button>
            )}
          </div>
        )}

        {!list.is_archive && doneItems.length > 0 && wantDone && (
          <div className="space-y-1.5 pt-1">
            {doneItems.map((item) => (
              <ItemRow
                key={item.id}
                item={item}
                list={list}
                isSettling={false}
                isFresh={false}
                addedByInitials={initialsFor(item.created_by, members, memberEmails)}
                doneByInitials={initialsFor(item.done_by, members, memberEmails)}
                attachmentCount={attachmentCounts.get(item.id) ?? 0}
                onToggleDone={toggleDone}
                onRequestEdit={setEditingItem}
                onDelete={deleteItem}
                onRequestMove={setMovingItem}
                onRequestService={setServicingItem}
                onPromote={promoteItem}
                profileInitials={item.profile ? profileInitials(item.profile, members) : null}
                onBumpEpisode={bumpItemEpisode}
                onRequestDue={setDuingItem}
                onSnooze={snoozeItem}
                  onToggleRecommend={toggleRecommend}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-5 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">Sorted</h1>
        <div className="flex items-center gap-2">
          <Link
            href="/settings"
            aria-label="Settings"
            title="Settings"
            className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-700 bg-slate-900/60 text-slate-400 hover:text-slate-200"
          >
            <Settings className="h-4 w-4" />
          </Link>
          <span
            title={userEmail ?? "Signed in"}
            aria-label={userEmail ? `Signed in as ${userEmail}` : "Signed in"}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 text-sm font-semibold text-white shadow-md"
          >
            {myInitials}
          </span>
        </div>
      </div>

      {groups.length > 0 && (
        <PillRail
          groups={groups}
          lists={lists}
          items={items}
          activeGroup={activeGroup}
          freshGroups={freshGroupNames}
          onSelect={selectGroup}
        />
      )}

      <div className="space-y-4">
        <div className="rounded-2xl border border-blue-500/20 bg-slate-900/70 p-4 shadow-lg shadow-blue-950/30 backdrop-blur">
          <textarea
            value={dictation}
            onChange={(e) => {
              dictationRef.current = e.target.value;
              setDictation(e.target.value);
            }}
            placeholder="Say anything — for any list, or ask a question..."
            rows={3}
            className="w-full resize-none bg-transparent text-sm text-slate-100 placeholder-slate-500 outline-none"
          />
          {listPhoto && (
            <div className="mt-1 flex w-fit items-center gap-1.5 rounded-full border border-slate-700 bg-slate-800/60 py-0.5 pl-2.5 pr-1 text-xs text-slate-300">
              <Paperclip className="h-3 w-3" />
              Photo will be attached to what you add
              <button
                onClick={() => setListPhoto(null)}
                aria-label="Don't attach the photo"
                title="Don't attach the photo"
                className="rounded-full p-0.5 text-slate-500 hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
          <div className="mt-2 flex items-center gap-2">
            <span className="mr-auto text-xs text-slate-500">
              {isRecording
                ? quickAddList
                  ? `"Go" to sort, "add direct" for ${quickAddList.name}`
                  : 'Say "go" when you\'re finished'
                : ""}
            </span>
            {isRecording && (
              <div className="flex h-5 items-end gap-0.5">
                {[0, 1, 2, 3, 4].map((i) => (
                  <span
                    key={i}
                    className="waveform-bar w-1 rounded-full bg-blue-400"
                    style={{ height: "100%", animationDelay: `${i * 0.12}s` }}
                  />
                ))}
              </div>
            )}
            <label
              title="Photograph a list"
              className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-slate-800 text-slate-200 hover:bg-slate-700"
            >
              <input
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void readPhoto(file);
                  e.target.value = "";
                }}
              />
              {isReadingPhoto ? (
                <span className="text-[10px]">...</span>
              ) : (
                <Camera className="h-4 w-4" />
              )}
              <span className="sr-only">Photograph a list</span>
            </label>
            <button
              onClick={toggleDictation}
              aria-label={isRecording ? "Stop dictation" : "Start dictation"}
              className={`flex h-10 w-10 items-center justify-center rounded-full transition ${
                isRecording
                  ? "bg-red-500 text-white shadow-[0_0_20px_rgba(239,68,68,0.5)]"
                  : "bg-slate-800 text-slate-200 hover:bg-slate-700"
              }`}
            >
              {isRecording ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <div className="flex gap-2">
          <button
            onClick={() => handleCapture()}
            disabled={isThinking || !dictation.trim()}
            className="min-w-0 flex-1 rounded-full bg-gradient-to-r from-blue-500 to-blue-600 px-3 py-3 text-sm font-semibold text-white shadow-[0_0_25px_rgba(37,99,235,0.35)] transition hover:shadow-[0_0_30px_rgba(37,99,235,0.5)] disabled:opacity-50 disabled:shadow-none"
          >
            {isThinking ? "Working it out..." : "Go"}
          </button>
          {quickAddList && (
            <button
              onClick={() => void handleQuickAdd()}
              disabled={isThinking || !dictation.trim()}
              title={`Add straight to ${quickAddList.name}, without sorting`}
              aria-label={`Add straight to ${quickAddList.name}, without sorting`}
              className="flex max-w-[50%] shrink-0 items-center gap-1.5 rounded-full border border-blue-500/40 bg-slate-900/70 px-4 py-3 text-sm font-semibold text-blue-200 transition hover:bg-blue-500/15 disabled:opacity-50"
            >
              <Plus className="h-4 w-4 shrink-0" />
              <span className="truncate">{quickAddList.name}</span>
            </button>
          )}
        </div>
      </div>

      {receipt && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-900/25 px-3 py-2 text-sm">
          <b className="font-semibold text-emerald-200">{receipt.message}</b>
          {receipt.jumps.map((jump) => (
            <button
              key={jump.label}
              onClick={() => selectGroup(jump.group)}
              className="rounded-full border border-emerald-500/45 px-2.5 py-0.5 text-xs text-emerald-300 hover:bg-emerald-500/15"
            >
              {jump.label}
            </button>
          ))}
          <button
            onClick={() => void receipt.undo()}
            className="ml-auto text-xs text-slate-300 underline"
          >
            Undo
          </button>
        </div>
      )}

      {answer && (
        <div className="rounded-xl border border-blue-500/40 bg-blue-950/30 px-3 py-2 text-sm text-blue-100">
          {answer}
        </div>
      )}

      {via && !isThinking && (
        <p className="-mt-1 px-1 text-[11px] text-slate-500">
          via {modelLabel(via.model)} &middot; {(via.ms / 1000).toFixed(1)}s
        </p>
      )}

      {error && <p className="text-sm text-red-400">{error}</p>}
      {infoMessage && <p className="text-sm text-green-400">{infoMessage}</p>}

      <div className="space-y-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            value={globalQuery}
            onChange={(e) => setGlobalQuery(e.target.value)}
            placeholder="Search every list"
            aria-label="Search every list"
            className="w-full rounded-xl border border-slate-700 bg-slate-900/60 py-2 pl-9 pr-3 text-sm text-slate-100 placeholder-slate-500 outline-none focus:border-blue-500"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => readLists(visibleLists)}
            className={`flex items-center gap-2 rounded-full border px-4 py-2 text-sm backdrop-blur disabled:opacity-40 ${
              isReading
                ? "border-red-500/40 bg-red-500/10 text-red-300"
                : "border-slate-700 bg-slate-900/60 text-slate-200"
            }`}
          >
            {isReading ? <Square className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            {isReading ? "Stop reading" : "Read aloud"}
          </button>
          <button
            onClick={() => (shareOpen ? setShareOpen(false) : void openShare())}
            disabled={isEmailing}
            aria-expanded={shareOpen}
            className="flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900/60 px-4 py-2 text-sm text-slate-200 backdrop-blur disabled:opacity-40"
          >
            <Mail className="h-4 w-4" />
            {isEmailing ? "Sending..." : "Email / share"}
          </button>
          <button
            onClick={() => {
              setPickedLists(new Set(visibleLists.map((l) => l.id)));
              setPickerFor(pickerFor ? null : "read");
            }}
            className="rounded-full border border-slate-700 bg-slate-900/60 px-3 py-2 text-xs text-slate-400"
          >
            Choose lists
          </button>
        </div>

        {shareOpen && shareChoice && (
          <div className="space-y-3 rounded-xl border border-slate-700 bg-slate-900/70 p-3">
            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-wider text-slate-500">What</p>
              <div className="flex flex-wrap gap-1.5">
                {shareOptions.map((option) => (
                  <button
                    key={option.key}
                    onClick={() => setShareKey(option.key)}
                    aria-pressed={shareChoice.key === option.key}
                    className={`rounded-full border px-3 py-1 text-xs ${
                      shareChoice.key === option.key
                        ? "border-blue-500/60 bg-blue-500/15 text-blue-100"
                        : "border-slate-700 text-slate-300"
                    }`}
                  >
                    {option.label} · {option.items.length}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-wider text-slate-500">To</p>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { value: "me", label: "Email me" },
                  ...householdEmails.map((m) => {
                    const initials = members.find((x) => x.user_id === m.user_id)?.initials;
                    return {
                      value: m.user_id,
                      label: `Email ${initials ? initials.toUpperCase() : m.email.split("@")[0]}`,
                    };
                  }),
                  { value: "share", label: "Share with a friend…" },
                ].map((option) => (
                  <button
                    key={option.value}
                    onClick={() => setShareTo(option.value)}
                    aria-pressed={shareTo === option.value}
                    className={`rounded-full border px-3 py-1 text-xs ${
                      shareTo === option.value
                        ? "border-blue-500/60 bg-blue-500/15 text-blue-100"
                        : "border-slate-700 text-slate-300"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <p className="text-xs text-slate-400">
              {shareChoice.items.length === 0
                ? "Nothing in this one yet."
                : `${shareChoice.items.length} ${shareChoice.items.length === 1 ? "item" : "items"}: ${shareChoice.items
                    .slice(0, 4)
                    .map((i) => i.text)
                    .join(", ")}${shareChoice.items.length > 4 ? ", …" : ""}`}
              {shareTo === "share" && shareChoice.items.length > 0 && (
                <span className="block pt-1 text-slate-500">
                  Friends see titles, services{shareChoice.recommended ? " and your notes" : ""}. Not
                  progress, profiles or who added what.
                </span>
              )}
            </p>

            <div className="flex gap-2">
              <button
                onClick={() => void sendShare()}
                disabled={isEmailing || shareChoice.items.length === 0}
                className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
              >
                {shareTo === "share" ? <Share2 className="h-4 w-4" /> : <Mail className="h-4 w-4" />}
                {isEmailing ? "Sending..." : shareTo === "share" ? "Share" : "Send email"}
              </button>
              <button
                onClick={() => setShareOpen(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-400"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {pickerFor && (
          <div className="space-y-2 rounded-xl border border-slate-700 bg-slate-900/70 p-3">
            <div className="flex gap-2 text-xs">
              {(["read", "email"] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => setPickerFor(mode)}
                  className={`rounded-full border px-3 py-1 ${
                    pickerFor === mode
                      ? "border-blue-500/60 bg-blue-500/15 text-blue-100"
                      : "border-slate-700 text-slate-400"
                  }`}
                >
                  {mode === "read" ? "Read aloud" : "Email"}
                </button>
              ))}
            </div>
            {lists
              .filter((l) => !l.is_archive)
              .map((list) => (
                <label
                  key={list.id}
                  className="flex items-center gap-2 text-sm text-slate-200"
                >
                  <input
                    type="checkbox"
                    checked={pickedLists.has(list.id)}
                    onChange={(e) => {
                      setPickedLists((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(list.id);
                        else next.delete(list.id);
                        return next;
                      });
                    }}
                    className="h-4 w-4 accent-blue-500"
                  />
                  {list.name}
                </label>
              ))}
            <div className="flex gap-2">
              <button
                onClick={() => {
                  const chosen = lists.filter((l) => pickedLists.has(l.id));
                  if (chosen.length === 0) return;
                  if (pickerFor === "read") readLists(chosen);
                  else void emailLists(chosen);
                  setPickerFor(null);
                }}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white"
              >
                {pickerFor === "read" ? "Read them" : "Send"}
              </button>
              <button
                onClick={() => setPickerFor(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-400"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {isWatchGroup && (
          <div className="space-y-2">
            {(watcherOptions.length > 0 ||
              watcherFilter !== ALL_SHOWS ||
              onlyRecommended ||
              items.some((i) => i.recommended)) && (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Whose shows">
                <button
                  onClick={() => setOnlyRecommended((on) => !on)}
                  aria-pressed={onlyRecommended}
                  className={`flex items-center gap-1 rounded-full border px-3 py-1 text-xs transition ${
                    onlyRecommended
                      ? "border-amber-400/70 bg-amber-500/20 text-amber-100"
                      : "border-slate-700 bg-slate-900/60 text-slate-300 hover:text-slate-100"
                  }`}
                >
                  <Star className={`h-3 w-3 ${onlyRecommended ? "fill-amber-300" : ""}`} />
                  Recommended
                </button>
                {[
                  { value: ALL_SHOWS, label: "All" },
                  { value: TOGETHER, label: "Together" },
                  ...watcherOptions.map((w) => ({ value: w, label: w })),
                ].map((option) => (
                  <button
                    key={option.value || "all"}
                    onClick={() => chooseWatcher(option.value)}
                    aria-pressed={watcherFilter === option.value}
                    className={`rounded-full border px-3 py-1 text-xs transition ${
                      watcherFilter === option.value
                        ? "border-violet-400/70 bg-violet-500/20 text-violet-100"
                        : "border-slate-700 bg-slate-900/60 text-slate-300 hover:text-slate-100"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                value={watchQuery}
                onChange={(e) => setWatchQuery(e.target.value)}
                placeholder="Have we watched this?"
                aria-label="Search everything you have watched"
                className="w-full rounded-xl border border-slate-700 bg-slate-900/60 py-2 pl-9 pr-3 text-sm text-slate-100 placeholder-slate-500 outline-none focus:border-blue-500"
              />
            </div>

            {verdict && (
              <p
                className={`rounded-xl border px-3 py-2 text-sm ${
                  verdict.found
                    ? "border-emerald-500/40 bg-emerald-900/25 text-emerald-100"
                    : "border-slate-700 bg-slate-900/60 text-slate-300"
                }`}
              >
                {verdict.text}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => void pickSomething()}
                disabled={isPicking}
                className="flex items-center gap-2 rounded-full border border-blue-500/50 bg-blue-500/15 px-4 py-2 text-sm text-blue-100 disabled:opacity-40"
              >
                <Sparkles className="h-4 w-4" />
                {isPicking ? "Having a think..." : "Pick something"}
              </button>

              <button
                onClick={() => void findReleaseDays()}
                disabled={isFindingDays}
                title="Search the web for the day each show's new episodes come out"
                className="flex items-center gap-2 rounded-full border border-slate-600 bg-slate-500/10 px-4 py-2 text-sm text-slate-200 disabled:opacity-40"
              >
                <CalendarSearch className="h-4 w-4" />
                {isFindingDays ? (findProgress ?? "Checking schedules...") : "Find release days"}
              </button>

              <label
                title="Photograph a Continue Watching row to update where you're up to"
                className={`flex cursor-pointer items-center gap-2 rounded-full border border-slate-600 bg-slate-500/10 px-4 py-2 text-sm text-slate-200 ${
                  isReadingProgress ? "pointer-events-none opacity-40" : ""
                }`}
              >
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  disabled={isReadingProgress}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void readProgressPhoto(file);
                    e.target.value = "";
                  }}
                />
                <ScanLine className="h-4 w-4" />
                {isReadingProgress ? "Reading the screen..." : "Update from screen"}
              </label>

              <button
                onClick={() => setShowNetflixHelp((open) => !open)}
                disabled={isImportingNetflix}
                aria-expanded={showNetflixHelp}
                className="flex items-center gap-2 rounded-full border border-slate-600 bg-slate-500/10 px-4 py-2 text-sm text-slate-200 disabled:opacity-40"
              >
                <FileUp className="h-4 w-4" />
                {isImportingNetflix ? "Reading history..." : "Netflix history"}
              </button>
            </div>

            {showNetflixHelp && (
              <div className="space-y-2 rounded-xl border border-slate-700 bg-slate-900/70 px-3 py-3 text-sm text-slate-300">
                <p className="font-semibold text-slate-100">Update from your Netflix history</p>
                <ol className="list-decimal space-y-1 pl-5 text-xs text-slate-400">
                  <li>
                    In a web browser (not the Netflix app), go to netflix.com and open{" "}
                    <b className="text-slate-300">Account → Profiles</b>.
                  </li>
                  <li>
                    Choose a profile, then <b className="text-slate-300">Viewing activity</b>.
                  </li>
                  <li>
                    Scroll to the bottom and tap <b className="text-slate-300">Download all</b>.
                  </li>
                  <li>Come back here and choose that file. Do it once per profile.</li>
                </ol>
                <div className="flex gap-2">
                  <label
                    className={`cursor-pointer rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white ${
                      isImportingNetflix ? "pointer-events-none opacity-40" : ""
                    }`}
                  >
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      className="sr-only"
                      disabled={isImportingNetflix}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void importNetflix(file);
                        e.target.value = "";
                      }}
                    />
                    {isImportingNetflix ? "Reading..." : "Choose the file"}
                  </label>
                  <button
                    onClick={() => setShowNetflixHelp(false)}
                    className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-400"
                  >
                    Close
                  </button>
                </div>
              </div>
            )}

            {picks?.map((pick) => (
              <div
                key={pick.item_id}
                className="rounded-xl border border-blue-500/35 bg-blue-950/30 px-3 py-2"
              >
                <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-100">
                  {pick.text}
                  {pick.service && (
                    <span className="rounded border border-slate-600 bg-slate-500/10 px-1.5 text-[10px] font-normal text-slate-300">
                      {pick.service}
                    </span>
                  )}
                </p>
                <p className="mt-1 text-sm text-slate-300">{pick.reason}</p>
                <button
                  onClick={() => {
                    const item = items.find((i) => i.id === pick.item_id);
                    if (item) void promoteItem(item);
                    setPicks(null);
                  }}
                  className="mt-2 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white"
                >
                  Start watching
                </button>
              </div>
            ))}
          </div>
        )}

        {searchHits ? (
          <div className="space-y-1.5">
            <p className="text-xs uppercase tracking-wider text-slate-500">
              {searchHits.length} across every list
            </p>
            {searchHits.map((item) => {
              const list = listById(item.list_id);
              if (!list) return null;
              return (
                <div key={item.id} className="space-y-0.5">
                  <p className="text-[10px] uppercase tracking-wider text-slate-600">
                    {list.name}
                  </p>
                  <ItemRow
                    item={item}
                    list={list}
                    isSettling={false}
                    isFresh={false}
                    addedByInitials={initialsFor(item.created_by, members, memberEmails)}
                    doneByInitials={initialsFor(item.done_by, members, memberEmails)}
                  attachmentCount={attachmentCounts.get(item.id) ?? 0}
                    onToggleDone={toggleDone}
                    onRequestEdit={setEditingItem}
                    onDelete={deleteItem}
                    onRequestMove={setMovingItem}
                    onRequestService={setServicingItem}
                    onPromote={promoteItem}
                    profileInitials={item.profile ? profileInitials(item.profile, members) : null}
                    onBumpEpisode={bumpItemEpisode}
                    onRequestDue={setDuingItem}
                    onSnooze={snoozeItem}
                  />
                </div>
              );
            })}
            {searchHits.length === 0 && (
              <p className="text-sm text-slate-400">Nothing matches that.</p>
            )}
          </div>
        ) : loading ? (
          <p className="text-sm text-slate-400">Loading...</p>
        ) : lists.length === 0 ? (
          // Two very different reasons for an empty screen, and the wrong one
          // told a new person to go and run SQL.
          <p className="text-sm text-slate-400">
            {household
              ? "No lists yet. Add one in Settings, or just say something and one will be picked for it."
              : "You're not in a household yet, so there's nothing to show. Ask whoever set this up to add your email under Household in their settings, then reload."}
          </p>
        ) : (
          <div className="space-y-3">
            {visibleLists.map((list) =>
              renderList(list, visibleLists.length > 1)
            )}
          </div>
        )}
      </div>

      {/*
        These sit at page level rather than inside the row. Each row carries a
        backdrop blur, which creates its own stacking context, so a menu drawn
        inside one is trapped there and the rows below paint straight over it.
        A sheet is also the right shape on a phone, where a dropdown next to the
        last row would fall off the bottom of the screen.
      */}
      {/* A row can arrive from the other phone before its list has loaded, so
          the list is looked up rather than assumed. */}
      {editingItem && listById(editingItem.list_id) && (
        <EditSheet
          item={editingItem}
          list={listById(editingItem.list_id)!}
          household={household}
          attachments={attachments.filter((a) => a.item_id === editingItem.id)}
          onAttachmentsAdded={(added) => setAttachments((prev) => [...prev, ...added])}
          onAttachmentRemoved={(removed) =>
            setAttachments((prev) => prev.filter((a) => a.id !== removed.id))
          }
          onSave={(patch) => {
            void editItem(editingItem, patch);
            setEditingItem(null);
          }}
          onCancel={() => setEditingItem(null)}
        />
      )}

      {recommendingItem && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3"
          onClick={() => setRecommendingItem(null)}
        >
          <form
            role="dialog"
            aria-label="Why do you recommend it"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const note = recommendDraft.trim() || null;
              if (note !== (recommendingItem.recommend_note ?? null)) {
                void editItem(recommendingItem, { recommend_note: note });
              }
              setRecommendingItem(null);
            }}
            className="w-full max-w-md space-y-2 rounded-2xl border border-slate-700 bg-slate-900 p-3 shadow-2xl"
          >
            <p className="px-1 text-xs uppercase tracking-wider text-slate-500">
              ★ Why do you recommend &ldquo;{recommendingItem.text}&rdquo;?
            </p>
            <input
              autoFocus
              value={recommendDraft}
              onChange={(e) => setRecommendDraft(e.target.value)}
              placeholder="e.g. slow start, worth it by ep 3"
              maxLength={140}
              className="w-full rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-2 text-sm text-slate-100 outline-none focus:border-amber-400"
            />
            <div className="flex gap-2">
              <button
                type="submit"
                className="rounded-lg bg-amber-500 px-3 py-1.5 text-sm font-medium text-amber-950"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => setRecommendingItem(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-400"
              >
                Skip
              </button>
            </div>
          </form>
        </div>
      )}

      {duingItem && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3"
          onClick={() => setDuingItem(null)}
        >
          <div
            role="dialog"
            aria-label="When is this due"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-3 shadow-2xl"
          >
            <p className="px-1 pb-2 text-xs uppercase tracking-wider text-slate-500">
              When is &ldquo;{duingItem.text}&rdquo; due?
            </p>
            <div className="space-y-1">
              {[
                { label: "Today", value: localDateKey() },
                { label: "Tomorrow", value: addDays(1) },
                { label: "This week", value: addDays(7) },
                { label: "No particular day", value: null },
              ].map((choice) => (
                <button
                  key={choice.label}
                  onClick={() => {
                    void setDue(duingItem, choice.value);
                    setDuingItem(null);
                  }}
                  className="block w-full rounded-lg px-3 py-2.5 text-left text-sm text-slate-200 hover:bg-blue-500/20 hover:text-blue-100"
                >
                  {choice.label}
                </button>
              ))}
            </div>
            <button
              onClick={() => setDuingItem(null)}
              className="mt-2 w-full rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-400"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {movingItem && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3"
          onClick={() => setMovingItem(null)}
        >
          <div
            role="dialog"
            aria-label="Move to another list"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-3 shadow-2xl"
          >
            <p className="px-1 pb-2 text-xs uppercase tracking-wider text-slate-500">
              Move &ldquo;{movingItem.text}&rdquo; to
            </p>
            <div className="max-h-[60vh] space-y-1 overflow-y-auto">
              {moveTargets
                .filter((l) => l.id !== movingItem.list_id)
                .map((target) => (
                  <button
                    key={target.id}
                    onClick={() => {
                      void moveItem(movingItem, target.id);
                      setMovingItem(null);
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm text-slate-200 hover:bg-blue-500/20 hover:text-blue-100"
                  >
                    {target.name}
                    <span className="text-xs text-slate-500">
                      {target.group_name}
                      {target.is_archive ? " · archive" : ""}
                    </span>
                  </button>
                ))}
            </div>
            <button
              onClick={() => setMovingItem(null)}
              className="mt-2 w-full rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-400"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {servicingItem && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3"
          onClick={() => setServicingItem(null)}
        >
          <div
            role="dialog"
            aria-label="Set the streaming service"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-3 shadow-2xl"
          >
            <p className="px-1 pb-2 text-xs uppercase tracking-wider text-slate-500">
              Where can we watch &ldquo;{servicingItem.text}&rdquo;?
            </p>
            <div className="max-h-[60vh] space-y-1 overflow-y-auto">
              {(household?.services ?? []).map((service) => (
                <button
                  key={service}
                  onClick={() => {
                    void setItemService(servicingItem, service);
                    setServicingItem(null);
                  }}
                  className="block w-full rounded-lg px-3 py-2.5 text-left text-sm text-slate-200 hover:bg-blue-500/20 hover:text-blue-100"
                >
                  {service}
                </button>
              ))}
            </div>
            <button
              onClick={() => setServicingItem(null)}
              className="mt-2 w-full rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-400"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
