import { ChevronDown, ChevronRight, FolderUp, Loader2, Pencil, RefreshCw, Eye, EyeOff, HelpCircle, X, Play, Square } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pad } from './components/Pad';
import { PickSources } from './components/PickSources';
import { SampleBrowser } from './components/SampleBrowser';
import { SourceFolderRows } from './components/SourceFolderRows';
import { Toast } from './components/Toast';
import {
  categoryAccent, chokeGroupsFor, chooseLayout, DISPLAY_INDICES,
  PAD_COUNT, poolCategoryFor
} from './padLayout';
import { Category, Sample, SourceFolder } from './types';
import { ExportError, exportBatchKits, exportBatchSeparately, exportKitZip, kitSizeBytes } from './utils/exporter';
import {
  classifySample, getFilesFromDataTransfer, getFilesFromFileList, LOOSE_FILES_FOLDER, looksLikeLoop, looksNonDrum,
  newDropReport, ScanProgress
} from './utils/fileReader';
import { isLooseGroupName, mergeScannedFolders, skippedFoldersNotice, uniqueLooseName } from './utils/folderMerge';
import { planRemove, planToggle } from './utils/folderGroups';
import { expandCollections } from './utils/packSplit';
import { recordKit, uniqueKitCount } from './utils/freshness';
import { emptyKit, emptyPadsNotice, generateRandomKit, isUsableSample, KindCount, kindCountsByRow, KitOptions, KitResult, placeSample, rerollSinglePad, swapLocks } from './utils/kitGenerator';
import { SampleKind } from './utils/kinds';
import { BATCH_MAX, BATCH_MIN, loadBatchSize, loadQuickPreview, saveBatchSize, saveQuickPreview } from './utils/storedSettings';
import { PROGRESS_DELAY_MS, shouldShowProgress } from './utils/progressVisibility';
import { describeScanProgress, SCAN_UI_INTERVAL_MS, throttle } from './utils/scanProgress';
import { revokeSampleUrl } from './utils/sampleUrl';
import { startAudioKeepAlive } from './utils/audioKeepAlive';
import {
  buildBatch as buildBatchFor, DEFAULT_PREFIX, generateKitName, heldLayout, kitNameFor,
  lockedFrom as lockedFromPads, PREFIX_LENGTH, prefixForFolders, uniqueKitName
} from './utils/kitNaming';

/** Move copies every sample into the bundle, so a huge drop means a huge download. */
/** One kind in a breakdown sub-list: the same eye toggle as a type row, and the usable / total count. */
const KindRow: React.FC<{ entry: KindCount; isOff: boolean; busy: boolean; onToggle: () => void }> = ({ entry, isOff, busy, onToggle }) => (
  <li className={`flex justify-between items-center gap-2 text-xs uppercase font-medium ${isOff ? 'opacity-50' : ''}`}>
    <div className='flex items-center gap-2 min-w-0'>
      <button
        type='button'
        onClick={onToggle}
        disabled={busy}
        aria-pressed={!isOff}
        className='text-text-subtle hover:text-text-bright transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer'
        title={isOff ? `Use ${entry.label} samples again` : `Leave ${entry.label} samples out of every kit`}
        aria-label={`Include ${entry.label}`}
      >
        {isOff ? <EyeOff size={13} /> : <Eye size={13} />}
      </button>
      <span className='truncate category-ink'>{entry.label}</span>
    </div>
    <span className={`shrink-0 ${entry.usable > 0 ? 'text-text-bright' : 'text-text-muted-dark opacity-50'}`}>
      {entry.usable.toLocaleString()} / {entry.total.toLocaleString()}
    </span>
  </li>
);

const SIZE_WARN_BYTES = 200 * 1024 * 1024;

/**
 * crypto.randomUUID is secure-context only, and `npm run dev` binds 0.0.0.0 so the
 * app is routinely opened over plain http from another machine.
 */
const newId = (label: string) =>
  globalThis.crypto?.randomUUID?.() ??
  `${label}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

const formatMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * Held before pad 0 fires, on top of the buffering gate. Buffered is not the same as
 * able to make a sound immediately: the first play after the output stream has been idle
 * carries device start-up latency the readyState of a blob says nothing about. 150ms is
 * a deliberate, tuned-by-ear constant, not a measurement.
 */
const PREVIEW_LEAD_IN_MS = 150;

/** Gap between pads, measured from the previous pad's audible onset. Quick is tuned by ear, like the lead-in. */
const PREVIEW_GAP_MS = 750;
const PREVIEW_QUICK_GAP_MS = 350;

/** How long the warning toast stays up before dismissing itself. */
const WARNING_TOAST_MS = 5000;

const enabledSamples = (folders: SourceFolder[]) =>
  folders.filter(f => f.isEnabled !== false).flatMap(f => f.samples);

/** Focus moves into a dialog on open and back to its opener on close; Escape closes (when `canClose`); Tab cycles inside. */
const useDialogKeys = (
  isOpen: boolean,
  openerRef: React.RefObject<HTMLButtonElement | null>,
  dialogRef: React.RefObject<HTMLDivElement | null>,
  close: () => void,
  canClose: () => boolean = () => true
) => {
  useEffect(() => {
    if (!isOpen) return;
    const opener = openerRef.current;
    const dialog = dialogRef.current;
    dialog?.focus();

    const handleDialogKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (canClose()) close();
        return;
      }
      if (e.key !== 'Tab' || !dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')
      );
      if (focusable.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!dialog.contains(active) || (e.shiftKey && (active === first || active === dialog))) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleDialogKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDialogKeyDown);
      opener?.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);
};

export default function App() {
  const [sourceFolders, setSourceFolders] = useState<SourceFolder[]>([]);
  const [kitResult, setKitResult] = useState<KitResult>(emptyKit);
  const [lockedPads, setLockedPads] = useState<boolean[]>(new Array(PAD_COUNT).fill(false));
  const [isLoading, setIsLoading] = useState(false);
  /** One entry per dropped top-level entry while its scan runs; shown as pending rows under Source Folders. */
  const [scanning, setScanning] = useState<ScanProgress[]>([]);
  const [isExporting, setIsExporting] = useState(false);
  /** True while a kit is being drawn (and its samples checked for duplicates). Controls that edit the kit are off meanwhile. */
  const [isGenerating, setIsGenerating] = useState(false);
  const [checkProgress, setCheckProgress] = useState<{ kind: 'pads' | 'kits'; done: number; total: number } | null>(null);
  const [exportProgress, setExportProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [kitPrefix, setKitPrefix] = useState(DEFAULT_PREFIX);
  // Once the user types their own prefix, stop deriving it from the folder list.
  const [prefixEdited, setPrefixEdited] = useState(false);
  const [kitSuffix, setKitSuffix] = useState('KIT');
  /** True once the suffix was rolled (first drop) or touched by the user; from then on folder changes never reroll it. */
  const suffixSettled = useRef(false);
  /** The most kits a batch download produces, the on-screen kit included; fewer when the samples run out first. */
  const [batchSize, setBatchSize] = useState(loadBatchSize);
  const [batchAsZip, setBatchAsZip] = useState(false);
  const [isBatchOpen, setIsBatchOpen] = useState(false);
  const batchButtonRef = useRef<HTMLButtonElement>(null);
  const batchDialogRef = useRef<HTMLDivElement>(null);
  const [trimSilence, setTrimSilence] = useState(true);
  const [skipLoops, setSkipLoops] = useState(true);
  const [skipNonDrums, setSkipNonDrums] = useState(true);
  /**
   * Types switched off in the breakdown card, as pool categories. A `Set` rather than
   * flags so the count of them is never a thing that can disagree with the rows.
   */
  const [disabledTypes, setDisabledTypes] = useState<ReadonlySet<Category>>(new Set());
  const [disabledKinds, setDisabledKinds] = useState<ReadonlySet<SampleKind>>(new Set());
  /** Breakdown rows whose kind sub-list the user opened or closed; a row not in here follows its default. */
  const [kindListOpen, setKindListOpen] = useState<Partial<Record<Category, boolean>>>({});
  const [showWarning, setShowWarning] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const helpButtonRef = useRef<HTMLButtonElement>(null);
  const helpDialogRef = useRef<HTMLDivElement>(null);
  const helpBodyRef = useRef<HTMLDivElement>(null);
  const [isBrowserOpen, setIsBrowserOpen] = useState(false);
  const browserOpenerRef = useRef<HTMLButtonElement | null>(null);
  /** The pad the browser was opened for, or null when it was opened from Usable Samples. */
  const [browserPad, setBrowserPad] = useState<number | null>(null);
  const browserDialogRef = useRef<HTMLDivElement>(null);
  // Which pad to audition, and a counter so repeated shuffles of the same pad each fire.
  const [audition, setAudition] = useState<{ index: number; token: number }>({ index: -1, token: 0 });
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [autoPreview, setAutoPreview] = useState(false);
  /** Shorter gap between pads. Applies to every preview, manual or auto; read live by the running preview through its ref. */
  const [quickPreview, setQuickPreview] = useState(loadQuickPreview);
  const quickPreviewRef = useRef(false);
  const quickLabelRef = useRef<HTMLLabelElement>(null);
  quickPreviewRef.current = quickPreview;
  const [spinningPads, setSpinningPads] = useState<boolean[]>(new Array(PAD_COUNT).fill(false));
  const generationId = useRef(0);
  const generating = useRef(false);
  const previewTimerIds = useRef<number[]>([]);
  const spinTimerIds = useRef<number[]>([]);
  const lastStoppedTime = useRef(0);
  const previewButtonRef = useRef<HTMLButtonElement>(null);
  /** Set when a pointerdown or Space keydown on the Preview button stopped a running preview; the click that follows must not start one again. */
  const stoppedByPress = useRef(false);
  /** Pad index -> id of the sample that pad has finished buffering. */
  const readyPads = useRef(new Map<number, string>());
  /**
   * Names written into a bundle this session. Only a real export lands here: generating
   * a kit and rolling past it must never make a later kit collide with a phantom.
   */
  const exportedNames = useRef(new Set<string>());
  const allowHintShown = useRef(false);
  /** Removes the in-flight `pad-ready` gate listener, if a preview is waiting on one. */
  const readyWaitCleanup = useRef<(() => void) | null>(null);
  // Detaches the listener waiting for the current step's `pad-started`; stopPreview must
  // remove it, or a stopped sequence resumes when that pad is next played.
  const padStartedCleanup = useRef<(() => void) | null>(null);

  /**
   * Dev convenience: `?seed` on a dev server fills the grid from a generic set of invented filenames,
   * so the layout can be judged with content in it. Both guards matter — the env check is
   * what lets the bundler drop the seed module from a production build, and the query
   * param is what keeps a normal dev session starting empty like the real thing.
   */
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const seed = new URLSearchParams(window.location.search).get('seed');
    if (seed === null) return;
    // `?seed=20` fakes twenty folders, which is how the sidebar's scrolling gets tested.
    const count = Math.min(Math.max(parseInt(seed || '1', 10) || 1, 1), 50);
    let cancelled = false;
    import('./devSeed').then(async ({ devSeedFolders }) => {
      if (cancelled) return;
      const folders = devSeedFolders(count);
      const samples = folders.flatMap(f => f.samples);
      setSourceFolders(folders);
      const seeded = await generateRandomKit(samples, [], { skipLoops: true, skipNonDrums: true });
      if (cancelled) return;
      setKitResult(seeded);
      setKitPrefix(prefixForFolders(folders));
      suffixSettled.current = true;
      setKitSuffix(generateKitName(folders[0].name).suffix);
    });
    return () => { cancelled = true; };
  }, []);

  // Mounted for the app's lifetime: pads buffer long before any preview is requested,
  // so the registry has to be listening before startPreview is ever called.
  useEffect(() => {
    const onPadReady = (e: Event) => {
      const { index, sampleId } = (e as CustomEvent<{ index: number; sampleId: string }>).detail;
      readyPads.current.set(index, sampleId);
    };
    window.addEventListener('pad-ready', onPadReady);
    return () => window.removeEventListener('pad-ready', onPadReady);
  }, []);

  const dismissWarning = React.useCallback(() => setShowWarning(false), []);

  const stopSpinAnimation = React.useCallback(() => {
    spinTimerIds.current.forEach(id => clearTimeout(id));
    spinTimerIds.current = [];
    setSpinningPads(new Array(PAD_COUNT).fill(false));
  }, []);

  const stopPreview = React.useCallback(() => {
    lastStoppedTime.current = Date.now();
    previewTimerIds.current.forEach(id => clearTimeout(id));
    previewTimerIds.current = [];
    readyWaitCleanup.current?.();
    readyWaitCleanup.current = null;
    padStartedCleanup.current?.();
    padStartedCleanup.current = null;
    setIsPreviewing(false);
    window.dispatchEvent(new CustomEvent('stop-all-audio'));
  }, []);

  /**
   * Takes the kit to preview as an argument rather than reading `kit` state: a generate
   * calls setKitResult and startPreview in the same tick, so the state read here would
   * still be the previous kit.
   */
  const startPreview = React.useCallback((kitToPreview: (Sample | null)[]) => {
    stopPreview();
    setIsPreviewing(true);

    const padOrder = Array.from({ length: PAD_COUNT }, (_, i) => i);
    let currentStep = 0;

    const playNextStep = () => {
      if (currentStep >= padOrder.length) {
        setIsPreviewing(false);
        return;
      }

      const padIndex = padOrder[currentStep];
      currentStep++;

      let stepAdvanced = false;

      const advanceStep = () => {
        if (stepAdvanced) return;
        stepAdvanced = true;

        const gapMs = quickPreviewRef.current ? PREVIEW_QUICK_GAP_MS : PREVIEW_GAP_MS;
        if (currentStep < padOrder.length) {
          const timerId = window.setTimeout(playNextStep, gapMs);
          previewTimerIds.current.push(timerId);
        } else {
          const endTimerId = window.setTimeout(() => {
            setIsPreviewing(false);
          }, gapMs);
          previewTimerIds.current.push(endTimerId);
        }
      };

      const onPadStarted = (e: Event) => {
        if ((e as CustomEvent<number>).detail === padIndex) {
          detach();
          advanceStep();
        }
      };
      const detach = () => {
        window.removeEventListener('pad-started', onPadStarted);
        if (padStartedCleanup.current === detach) padStartedCleanup.current = null;
      };

      window.addEventListener('pad-started', onPadStarted);
      padStartedCleanup.current = detach;

      // Fallback timer in case pad is empty or audio playback fails/errors
      const fallbackTimerId = window.setTimeout(() => {
        detach();
        advanceStep();
      }, 1000);
      previewTimerIds.current.push(fallbackTimerId);

      // Quick gaps are shorter than most samples: each pad cuts off the previous one instead of stacking on it.
      if (quickPreviewRef.current) window.dispatchEvent(new CustomEvent('stop-all-audio'));
      window.dispatchEvent(new CustomEvent('play-pad', { detail: padIndex }));
    };

    /**
     * Pad 01 used to fire on a flat 100ms tick while every later pad got 750ms+ of extra
     * buffering, so on a cold generate only pad 01 was told to play while still decoding.
     * This gate holds the sequence until every pad reports buffered — necessary, but it
     * was not sufficient on its own: pad 01 still sounded late with the gate alone, which
     * is why the lead-in below and the onset-accurate `pad-started` in Pad exist.
     */
    const isReady = (sample: Sample | null, index: number) =>
      !sample || readyPads.current.get(index) === sample.id;

    /**
     * The lead-in is keyed on whether the audio was cold, not on who asked. Keying it on
     * auto-vs-manual gave manual preview a 0ms start even when it had just waited on the
     * gate — pressing Preview Kit straight after a generate put pad 01 back exactly where
     * this whole fix started. Pads already buffered need no lead-in whoever asked, and
     * auto preview always arrives cold, so its behaviour is unchanged in practice.
     */
    const startSequence = (waitedForBuffering: boolean) => {
      const leadInMs = waitedForBuffering ? PREVIEW_LEAD_IN_MS : 0;
      const leadInTimerId = window.setTimeout(playNextStep, leadInMs);
      previewTimerIds.current.push(leadInTimerId);
    };

    if (kitToPreview.every(isReady)) {
      startSequence(false);
      return;
    }

    const beginWhenReady = () => {
      if (!kitToPreview.every(isReady)) return;
      readyWaitCleanup.current?.();
      readyWaitCleanup.current = null;
      startSequence(true);
    };

    window.addEventListener('pad-ready', beginWhenReady);
    // Ceiling so a sample that never decodes cannot leave the preview hanging.
    const ceilingTimerId = window.setTimeout(() => {
      readyWaitCleanup.current?.();
      readyWaitCleanup.current = null;
      startSequence(true);
    }, 2000);
    previewTimerIds.current.push(ceilingTimerId);

    readyWaitCleanup.current = () => {
      window.removeEventListener('pad-ready', beginWhenReady);
      clearTimeout(ceilingTimerId);
    };
  }, [stopPreview]);

  const previewKit = React.useCallback(() => {
    // The pointerdown or Space keydown already stopped it; a slow click (over the 200 ms grace below) must not restart it.
    if (stoppedByPress.current) {
      stoppedByPress.current = false;
      return;
    }
    if (isPreviewing || Date.now() - lastStoppedTime.current < 200) {
      stopPreview();
      return;
    }

    if (generating.current) return;
    startPreview(kitResult.kit);
  }, [isPreviewing, stopPreview, startPreview, kitResult.kit]);

  // Ticking the box means 'preview what I am looking at now', not 'from the next generate'.
  // Unticking only stops future automatic previews; a running one is left to finish.
  const toggleAutoPreview = (checked: boolean) => {
    setAutoPreview(checked);
    if (checked && !isPreviewing && !generating.current && kitResult.kit.some(s => s !== null)) {
      startPreview(kitResult.kit);
    }
  };

  // Keeps the audio output (and Bluetooth headphones) awake; see audioKeepAlive. Retries on every
  // interaction until the browser accepts it: a drop or a bare Shift press does not unlock audio.
  useEffect(() => {
    const events = ['pointerdown', 'keydown', 'drop', 'focus'] as const;
    const stop = () => events.forEach(name => window.removeEventListener(name, start, true));
    const start = () => {
      void startAudioKeepAlive().then(running => { if (running) stop(); });
    };
    events.forEach(name => window.addEventListener(name, start, true));
    return stop;
  }, []);

  useEffect(() => {
    if (!isPreviewing) return;

    const handleGlobalInteraction = (e: Event) => {
      // Quick changes the pace of the running preview; it must not stop it.
      if (e.target instanceof Node && quickLabelRef.current?.contains(e.target)) return;
      if (e.target instanceof Node && previewButtonRef.current?.contains(e.target)) {
        if (e.type === 'pointerdown') {
          stoppedByPress.current = true;
          // The click follows pointerup in the same task; whatever is left over (drag off the button, no click) is cleared right after.
          const clear = () => window.setTimeout(() => { stoppedByPress.current = false; }, 0);
          window.addEventListener('pointerup', clear, { once: true });
          window.addEventListener('pointercancel', clear, { once: true });
        } else if (e.type === 'keydown' && (e as KeyboardEvent).key === ' ') {
          // Space clicks on keyup, after this stop. Enter clicks on keydown and must still toggle off.
          stoppedByPress.current = true;
          // Also on blur: a keyup lost to another window would leave the flag set and swallow the next real click.
          const clearKey = () => window.setTimeout(() => { stoppedByPress.current = false; }, 0);
          window.addEventListener('keyup', clearKey, { once: true });
          window.addEventListener('blur', clearKey, { once: true });
        }
      }
      stopPreview();
    };

    window.addEventListener('pointerdown', handleGlobalInteraction, true);
    window.addEventListener('keydown', handleGlobalInteraction, true);
    return () => {
      window.removeEventListener('pointerdown', handleGlobalInteraction, true);
      window.removeEventListener('keydown', handleGlobalInteraction, true);
    };
  }, [isPreviewing, stopPreview]);

  useEffect(() => {
    return () => stopPreview();
  }, [stopPreview]);

  // dragenter/dragleave also fire for every child element, so the overlay is driven
  // by a depth counter rather than by the raw events.
  const dragDepth = useRef(0);
  const [isDragging, setIsDragging] = useState(false);

  const samples = useMemo(() => enabledSamples(sourceFolders), [sourceFolders]);
  const kit = kitResult.kit;
  // An emptied library hides the whole breakdown card, so a switched-off type or kind would stay
  // off with no eye left to turn it back on. A fresh library starts with everything on.
  useEffect(() => {
    if (sourceFolders.length > 0) return;
    setDisabledTypes(prev => (prev.size === 0 ? prev : new Set()));
    setDisabledKinds(prev => (prev.size === 0 ? prev : new Set()));
  }, [sourceFolders.length]);
  const chokeGroups = chokeGroupsFor(kit);

  /**
   * The only place the warning toast is timed. `Toast` is presentational: it ran a
   * second 5s timer of its own, which never reliably fired because its `onClose` prop
   * is a fresh closure each render and sat in the effect's dependency list.
   */
  useEffect(() => {
    if (kitResult.substituted.length > 0 || kitResult.empty.length > 0 || kitResult.unavailableRoles.length > 0) {
      setShowWarning(true);
      const timer = setTimeout(() => setShowWarning(false), WARNING_TOAST_MS);
      return () => clearTimeout(timer);
    } else {
      setShowWarning(false);
    }
  }, [kitResult]);

  // Help and batch dialogs: focus moves in on open and back to the opener on close; Escape
  // closes; Tab cycles inside the dialog. The batch dialog ignores Escape while building or exporting.
  const isExportingRef = useRef(false);
  isExportingRef.current = isExporting;
  useDialogKeys(isHelpOpen, helpButtonRef, helpDialogRef, () => setIsHelpOpen(false));
  // Declared after the hook above, which focuses the dialog itself: the arrow and page keys scroll only the focused body.
  useEffect(() => {
    if (isHelpOpen) helpBodyRef.current?.focus();
  }, [isHelpOpen]);
  useDialogKeys(isBatchOpen, batchButtonRef, batchDialogRef, () => setIsBatchOpen(false), () => !isExportingRef.current && !generating.current);
  // Registered once per open, so it reaches the newest closeBrowser (and its folders) through a ref.
  const closeBrowserRef = useRef<(pick?: Sample) => void>(() => {});
  /** The browser's opener while the refill after closing has it disabled, so it could not take focus back. */
  const refocusAfterRefill = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (isGenerating || !refocusAfterRefill.current) return;
    if (document.activeElement === document.body) refocusAfterRefill.current.focus();
    refocusAfterRefill.current = null;
  }, [isGenerating, kitResult]);
  useDialogKeys(isBrowserOpen, browserOpenerRef, browserDialogRef, () => closeBrowserRef.current());

  // The key handler below is registered once, so it reaches the newest randomizeKit and
  // help state through these refs rather than closing over stale values.
  const randomizeRef = useRef<() => void>(() => {});
  const helpOpenRef = useRef(false);
  helpOpenRef.current = isHelpOpen || isBatchOpen || isBrowserOpen;
  const spaceHandled = useRef(false);

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.target instanceof HTMLSelectElement) return;
      if (e.target instanceof HTMLElement && e.target.isContentEditable) return;
      // Custom toggles (the collection parent eye) expect Space to activate them.
      if (e.key === ' ' && e.target instanceof HTMLElement && e.target.matches('[role=checkbox],[role=switch],[role=radio],[role=menuitemcheckbox]')) return;
      // Buttons, links and summaries keep Space as their own activation key; only the generate
      // button and a pad's play button (a pad was just clicked) hand it to the shortcut.
      if (e.key === ' ' && e.target instanceof HTMLElement && e.target.closest('button,a[href],summary') && !e.target.closest('[data-generate],[data-space-generates]')) return;
      if (e.repeat) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // The dialog owns the keyboard while it is open: no pad hotkeys, no generating.
      if (helpOpenRef.current) return;

      if (e.key === ' ') {
        // Space generates from anywhere except a focused button, link or summary (which it
        // activates; a pad's play button does not count) and the fields above. Enter still activates a focused button.
        e.preventDefault();
        spaceHandled.current = true;
        randomizeRef.current();
        return;
      }

      const KEY_TO_PAD: Record<string, number> = {
        '1': 12, '2': 13, '3': 14, '4': 15,
        'q': 8, 'w': 9, 'e': 10, 'r': 11,
        'a': 4, 's': 5, 'd': 6, 'f': 7,
        'y': 0, 'z': 0, 'x': 1, 'c': 2, 'v': 3
      };

      const key = e.key.toLowerCase();
      const padIndex = KEY_TO_PAD[key];

      if (padIndex !== undefined) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('play-pad', { detail: padIndex }));
      }
    };

    // A button is clicked by Space on keyup; cancel that too when keydown generated instead.
    const handleGlobalKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' && spaceHandled.current) {
        e.preventDefault();
        spaceHandled.current = false;
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    window.addEventListener('keyup', handleGlobalKeyUp);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
      window.removeEventListener('keyup', handleGlobalKeyUp);
    };
  }, []);

  const kitOptions = { skipLoops, skipNonDrums, disabledTypes, disabledKinds };

  const exportName = kitNameFor(kitPrefix, kitSuffix, kitResult.layout.columnsId);
  const loopCount = useMemo(() => samples.filter(s => s.isLoop).length, [samples]);
  const nonDrumCount = useMemo(() => samples.filter(s => s.isNonDrum && !s.isLoop).length, [samples]);
  const activeFoldersCount = useMemo(
    () => sourceFolders.filter(f => f.isEnabled !== false).length,
    [sourceFolders]
  );
  const usableCount = useMemo(
    () => samples.filter(s => isUsableSample(s, kitOptions)).length,
    [samples, skipLoops, skipNonDrums, disabledTypes, disabledKinds, kitResult]
  );
  // The generator flags duplicates in place, so a new kit result is the signal to recount.
  const skippedDuplicates = useMemo(
    () => samples.filter(s => s.isDuplicate).length,
    [samples, kitResult]
  );
  const categoryStats = useMemo(() => {
    const stats: Record<Category, { usable: number; total: number }> = {
      Kick: { usable: 0, total: 0 },
      Snare: { usable: 0, total: 0 },
      Clap: { usable: 0, total: 0 },
      CHH: { usable: 0, total: 0 },
      OHH: { usable: 0, total: 0 },
      Hat: { usable: 0, total: 0 },
      Crash: { usable: 0, total: 0 },
      Perc: { usable: 0, total: 0 },
      Other: { usable: 0, total: 0 }
    };
    samples.forEach(s => {
      // Counted under the pool the sample is actually drawn from: generic hats are
      // closed hats and crashes are percussion, so rows for them would read as unused
      // while their samples sit on CHH and Perc pads.
      const row = poolCategoryFor(s);
      stats[row].total += 1;
      if (isUsableSample(s, kitOptions)) {
        stats[row].usable += 1;
      }
    });
    return stats;
  }, [samples, skipLoops, skipNonDrums, disabledTypes, disabledKinds, kitResult]);

  const kindCounts = useMemo(
    () => kindCountsByRow(samples, kitOptions),
    [samples, skipLoops, skipNonDrums, disabledTypes, disabledKinds, kitResult]
  );

  const KIND_LIST_ROWS: Category[] = ['Kick', 'Snare', 'Clap', 'Perc'];
  const BREAKDOWN_ROWS: Category[] = ['Kick', 'Snare', 'Clap', 'CHH', 'OHH', 'Perc', 'Other'];
  const BREAKDOWN_LABELS: Partial<Record<Category, string>> = {
    CHH: 'CHH + HAT',
    Perc: 'PERC + CRASH'
  };

  /**
   * Keeps the preset prefix in step with the folder that is actually loaded. Removing
   * or disabling the folder the name came from used to leave its name behind, so a kit
   * built entirely from "BBBB" still exported as "AAAA-…".
   */
  const syncPrefix = (folders: SourceFolder[]) => {
    if (!latest.current.prefixEdited) setKitPrefix(prefixForFolders(folders));
  };

  const lockedFrom = (current: (Sample | null)[]) =>
    lockedFromPads(lockedPads, current);

  const handleDragOver = (e: React.DragEvent) => e.preventDefault();

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current += 1;
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setIsDragging(false);
  };

  // The newest committed state, for code that resumes after an await and would otherwise
  // read the values captured when the drop started.
  const latest = useRef({ sourceFolders, kit, lockedPads, kitOptions, prefixEdited, autoPreview });
  latest.current = { sourceFolders, kit, lockedPads, kitOptions, prefixEdited, autoPreview };

  /**
   * Samples the kits shown so far used, by id. Generating draws from the rest first and a pool
   * starts a new round once all of it was used, so the library is worked through before any
   * sample repeats. Folder changes need no reset: removed samples never come back and a new
   * folder's samples are not in the set, so they are drawn first.
   */
  const usedHistory = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    usedHistory.current = recordKit(usedHistory.current, kitResult.kit, samples, latest.current.kitOptions);
  }, [kitResult]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Read when a draw starts, not at render, so a draw straight after another sees its kit. */
  const freshOptions = (options: KitOptions): KitOptions => ({ ...options, usedBefore: usedHistory.current });

  /**
   * Runs one generation and reports to `checkProgress` only once it has taken longer than
   * PROGRESS_DELAY_MS. A newer generation supersedes an older one: the older resolves to
   * `null` and its caller must write nothing. The ref (not the state) is what click handlers
   * check, since state lags a render behind.
   */
  const runGeneration = async <T,>(
    job: (report: (done: number, total: number, kind?: 'pads' | 'kits') => void) => Promise<T>
  ): Promise<T | null> => {
    const id = ++generationId.current;
    generating.current = true;
    setIsGenerating(true);
    const started = Date.now();
    let last: { kind: 'pads' | 'kits'; done: number; total: number } | null = null;
    const show = () => {
      if (id === generationId.current && last && shouldShowProgress(Date.now() - started)) setCheckProgress(last);
    };
    const timer = window.setTimeout(show, PROGRESS_DELAY_MS);
    try {
      const result = await job((done, total, kind = 'pads') => { last = { kind, done, total }; show(); });
      return id === generationId.current ? result : null;
    } finally {
      window.clearTimeout(timer);
      if (id === generationId.current) {
        generating.current = false;
        setIsGenerating(false);
        setCheckProgress(null);
      }
    }
  };

  const processFiles = async (items: DataTransferItemList | File[]) => {
    setIsLoading(true);
    setError(null);

    const report = newDropReport();
    const showCount = (p: ScanProgress) =>
      setScanning(prev => prev.map(row => (row.folder === p.folder ? p : row)));
    const showCountThrottled = throttle(showCount, SCAN_UI_INTERVAL_MS);
    try {
      const onProgress = (p: ScanProgress) => {
        // The zero-count calls list every dropped entry at once and must not be throttled away.
        if (p.files === 0) setScanning(prev => (prev.some(row => row.folder === p.folder) ? prev : [...prev, p]));
        else showCountThrottled(p);
      };
      const scanned = Array.isArray(items)
        ? await getFilesFromFileList(items, { report, onProgress })
        : await getFilesFromDataTransfer(items, report, onProgress);
      // Unreadable files are not shown in the UI; they can be found in the dev tools console.
      if (report.rejected.length > 0) {
        console.warn(`Skipped ${report.rejected.length} sample(s) the app cannot read:`, report.rejected.map(r => `${r.name} (${r.reason})`));
      }
      // Read after the await: the scan may have outlived edits made through the keyboard.
      const current = latest.current;
      const topLevel = scanned
        .map(folder => ({ name: folder.name || LOOSE_FILES_FOLDER, files: folder.files }))
        .filter(folder => folder.files.length > 0);
      // The single place a collection is split, for the drop and the Pick folders route alike.
      // A collection already loaded lends its id, so children re-added after a removal rejoin it.
      const loadedParents = new Map(
        current.sourceFolders.filter(f => f.parent).map(f => [f.parent!.name.toLowerCase(), f.parent!.id])
      );
      const { folders: candidates, splits } = expandCollections(
        topLevel, LOOSE_FILES_FOLDER, name => loadedParents.get(name.toLowerCase()) ?? newId('collection')
      );
      // Loose files of a later drop are other files: they get a group of their own instead of being skipped.
      const looseGroups = candidates.map(folder =>
        folder.name === LOOSE_FILES_FOLDER && !folder.parent
          ? { ...folder, name: uniqueLooseName(current.sourceFolders, LOOSE_FILES_FOLDER) }
          : folder
      );
      const { accepted } = mergeScannedFolders(current.sourceFolders, looseGroups);
      // Counted per dropped entry, so a collection dropped twice reads as one folder, not seven.
      const acceptedNames = new Set(accepted.map(f => f.parent?.name ?? (isLooseGroupName(f.name, LOOSE_FILES_FOLDER) ? LOOSE_FILES_FOLDER : f.name)));
      const skippedNames = topLevel.filter(t => !acceptedNames.has(t.name)).map(t => t.name);
      const skippedNote = skippedFoldersNotice(skippedNames);
      // Visible even when other folders were added: a same-named folder from another pack is not loaded.
      if (skippedNote) setNotice(prev => [prev, skippedNote].filter(Boolean).join(' '));
      const newFolders: SourceFolder[] = [];

      for (const folder of accepted) {
        const samples: Sample[] = [];
        for (const { file, path } of folder.files) {
          const { category, kind } = classifySample(file.name, path);

          samples.push({
            id: newId('sample'),
            file,
            name: file.name,
            category,
            kind,
            // The category is passed so the break rule can stay off anything the
            // categoriser placed — a snare named "Break Snare" is still a snare.
            isLoop: looksLikeLoop(file.name, path, category),
            isNonDrum: looksNonDrum(category, file.name, path)
          });
        }

        newFolders.push({
          id: newId('folder'),
          name: folder.name,
          isEnabled: true,
          samples,
          ...(folder.parent ? { parent: folder.parent } : {})
        });
      }

      if (newFolders.length === 0) {
        // Everything already loaded: the skipped-folders notice above says so. Otherwise say why nothing was added.
        if (skippedNames.length === 0) setError('No .wav or .aiff files found in what you dropped. Move plays those two formats only.');
        return;
      }

      // Computed outside the state updater: updaters must stay pure, and StrictMode
      // double-invokes them.
      const wasEmpty = current.sourceFolders.length === 0;
      const updated = [...current.sourceFolders, ...newFolders];
      const allSamples = enabledSamples(updated);

      setSourceFolders(updated);
      const splitNotes = splits
        .map(sp => ({ name: sp.name, count: accepted.filter(f => f.parent?.name === sp.name).length }))
        .filter(sp => sp.count > 0)
        .map(sp => `Split "${sp.name}" into ${sp.count} sub-pack${sp.count === 1 ? '' : 's'}.`);
      const partialNotes = [...new Set(report.skippedFolders)].map(name => `Some entries in "${name}" could not be read.`);
      if (splitNotes.length + partialNotes.length > 0) setNotice(prev => [prev, ...splitNotes, ...partialNotes].filter(Boolean).join(' '));
      // Same batch as the real rows, so a pending row is swapped, not followed by a second one.
      setScanning([]);
      // The drop itself hashes nothing; only samples drawn into this kit are read. This
      // supersedes any generation still in flight, which then writes nothing.
      // A new kit stops a running preview, as Generate does.
      if (allSamples.length > 0) stopPreview();
      const next = allSamples.length > 0
        ? await runGeneration(report => generateRandomKit(
          allSamples,
          current.lockedPads.map((locked, idx) => (locked ? current.kit[idx] : null)),
          freshOptions(current.kitOptions),
          undefined,
          { onProgress: report }
        ))
        : null;
      if (next) {
        setKitResult(next);
      }
      // Re-read: the prefix may have been typed while the draw ran.
      if (!latest.current.prefixEdited) setKitPrefix(prefixForFolders(updated));
      // The suffix is only rolled for the first drop of the session; after that it is the user's
      // (typed, or the Randomize Suffix button), also when the list was emptied and refilled.
      if (wasEmpty && !suffixSettled.current) {
        suffixSettled.current = true;
        setKitSuffix(generateKitName(newFolders[0].name).suffix);
      }
    } catch (err) {
      console.error('Failed to process files:', err);
      setError('Error processing files. Please try again.');
    } finally {
      setScanning([]);
      setIsLoading(false);
    }
  };

  // Deliberately not memoised: a stale closure here would make every drop after the
  // first build its kit from that folder alone and ignore locked pads. processFiles reads
  // `latest` after its scan, so changes made while it ran are kept.
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setIsDragging(false);
    // Dragged text or a link carries no files: nothing to scan, nothing to report.
    if (!Array.from(e.dataTransfer.types ?? []).includes('Files')) return;
    // Two overlapping scans would both capture the same state, and a drop's generation would
    // supersede a pending remove/toggle/export, silently cancelling it. Same as the Pick buttons.
    if (isLoading || generating.current) {
      const message = isLoading
        ? 'Another folder is still loading. Drop again when it has finished.'
        : 'A kit is being built. Drop again in a moment.';
      setNotice(prev => (prev?.includes(message) ? prev : [prev, message].filter(Boolean).join(' ')));
      // Only this line goes away by itself; notices that were already showing stay.
      window.setTimeout(() => setNotice(prev => prev?.replace(message, '').replace(/\s{2,}/g, ' ').trim() || null), 6000);
      return;
    }
    if (e.dataTransfer.items) processFiles(e.dataTransfer.items);
  };

  // Pads that stay put keep their roles: without this, dropping the only source of a role
  // re-derives the grid under pads that did not move. An empty kit holds nothing, and the
  // empty-library layout must not be held.
  const heldLayoutFor = () => heldLayout(kit, kitResult.layout);

  // One path for a folder and for a whole collection: any number of ids, one regeneration.
  const removeFolders = async (ids: string[]) => {
    if (generating.current) return;
    const plan = planRemove(sourceFolders, ids, kit, lockedPads);
    if (!plan) return;
    const { updated, survivors, removed } = plan;
    const remaining = enabledSamples(updated);
    const heldLayout = heldLayoutFor();

    const next: KitResult | null = remaining.length > 0
      ? await runGeneration(report => generateRandomKit(remaining, survivors, freshOptions(kitOptions), heldLayout, { onProgress: report }))
      : {
        kit: survivors.map((s, idx) => (lockedPads[idx] ? s : null)),
        layout: chooseLayout(remaining),
        substituted: [],
        empty: [],
        unavailableRoles: []
      };
    if (!next) return; // superseded: nothing stale is written

    setSourceFolders(updated);
    setKitResult(next);
    syncPrefix(updated);

    // Revoked here rather than in an effect cleanup: StrictMode's double-mount would
    // run an unmount cleanup immediately and break every preview. A locked pad keeps
    // its sample even when its folder is removed, so only revoke what the new kit
    // no longer references — otherwise that pad's preview goes silently dead.
    const stillUsed = new Set(next.kit.filter((s): s is Sample => s !== null).map(s => s.id));
    removed.flatMap(f => f.samples).forEach(s => {
      if (!stillUsed.has(s.id)) revokeSampleUrl(s);
    });
  };

  const toggleFolders = async (ids: string[], enable: boolean) => {
    if (generating.current) return;
    const plan = planToggle(sourceFolders, ids, enable, kit, lockedPads);
    if (!plan) return;
    const { updated, survivors } = plan;
    const remaining = enabledSamples(updated);
    const heldLayout = heldLayoutFor();

    const next: KitResult | null = remaining.length > 0
      ? await runGeneration(report => generateRandomKit(remaining, survivors, freshOptions(kitOptions), heldLayout, { onProgress: report }))
      : {
        kit: survivors.map((s, idx) => (lockedPads[idx] ? s : null)),
        layout: chooseLayout(remaining),
        substituted: [],
        empty: [],
        unavailableRoles: []
      };
    if (!next) return;

    setSourceFolders(updated);
    setKitResult(next);
    syncPrefix(updated);
  };

  const handleExcludeSample = async (sampleId: string, padIndex?: number) => {
    if (generating.current) return;
    const updated = sourceFolders.map(f => ({
      ...f,
      samples: f.samples.map(s => (s.id === sampleId ? { ...s, isExcluded: true } : s))
    }));
    const remaining = enabledSamples(updated);
    const survivors = kit.map(sample => (sample?.id !== sampleId ? sample : null));
    const heldLayout = heldLayoutFor();

    const next: KitResult | null = remaining.length > 0
      ? await runGeneration(report => generateRandomKit(remaining, survivors, freshOptions(kitOptions), heldLayout, {
        onProgress: report, avoid: sourceFolders.flatMap(f => f.samples).filter(s => s.id === sampleId)
      }))
      : { kit: survivors, layout: chooseLayout(remaining), substituted: [], empty: [], unavailableRoles: [] };
    if (!next) return;

    // The lock belonged to the excluded sample; its replacement was never chosen by the user.
    setLockedPads(prev => prev.map((locked, idx) => (kit[idx]?.id === sampleId ? false : locked)));
    setSourceFolders(updated);
    setKitResult(next);
    if (padIndex !== undefined) {
      setAudition(prev => ({ index: padIndex, token: prev.token + 1 }));
    }
  };

  /**
   * Samples switched off since the browser opened. Only these are taken off the kit when it closes:
   * a disabled sample the user put on a pad by hand earlier must stay there.
   */
  const disabledThisSession = useRef(new Set<string>());

  /** The browser's disable button: flips one sample's exclusion at once; the kit catches up when the browser closes. */
  const toggleSampleExcluded = (sampleId: string) => {
    const wasExcluded = sourceFolders.flatMap(f => f.samples).find(s => s.id === sampleId)?.isExcluded ?? false;
    if (wasExcluded) disabledThisSession.current.delete(sampleId); else disabledThisSession.current.add(sampleId);
    setSourceFolders(prev => prev.map(f => (
      f.samples.some(s => s.id === sampleId)
        ? { ...f, samples: f.samples.map(s => (s.id === sampleId ? { ...s, isExcluded: !s.isExcluded } : s)) }
        : f
    )));
  };

  /** Opens the browser for the whole pool (`padIndex` undefined) or to choose one pad's sample. */
  const openBrowser = (opener: HTMLButtonElement, padIndex: number | null = null) => {
    browserOpenerRef.current = opener;
    disabledThisSession.current = new Set();
    setBrowserPad(padIndex);
    setIsBrowserOpen(true);
  };

  /**
   * Closing the browser. A sample chosen for a pad goes on it first, disabled or not. Then pads still
   * holding a sample disabled during this visit are refilled, and their locks dropped.
   */
  const closeBrowser = async (pick?: Sample) => {
    if (generating.current) return;
    const placed = pick && browserPad !== null ? placeSample(kitResult, samples, browserPad, pick, kitOptions) : kitResult;
    const locks = pick && browserPad !== null ? swapLocks(lockedPads, kitResult.kit, browserPad, pick) : lockedPads;
    const excluded = new Set(
      sourceFolders.flatMap(f => f.samples).filter(s => s.isExcluded && disabledThisSession.current.has(s.id)).map(s => s.id)
    );
    if (pick) excluded.delete(pick.id);
    const stale = placed.kit.some(sample => sample && excluded.has(sample.id));
    setIsBrowserOpen(false);
    setBrowserPad(null);
    if (!stale) {
      if (placed !== kitResult) { setLockedPads(locks); setKitResult(placed); }
      return;
    }
    const remaining = enabledSamples(sourceFolders);
    const survivors = placed.kit.map(sample => (sample && excluded.has(sample.id) ? null : sample));
    const held = heldLayout(placed.kit, placed.layout);
    refocusAfterRefill.current = browserOpenerRef.current;
    const next: KitResult | null = remaining.length > 0
      ? await runGeneration(report => generateRandomKit(remaining, survivors, freshOptions(kitOptions), held, {
        onProgress: report, avoid: placed.kit.filter((s): s is Sample => s !== null && excluded.has(s.id))
      }))
      : { kit: survivors, layout: chooseLayout(remaining), substituted: [], empty: [], unavailableRoles: [] };
    if (!next) return;
    setLockedPads(locks.map((locked, idx) => (placed.kit[idx] && excluded.has(placed.kit[idx]!.id) ? false : locked)));
    setKitResult(next);
  };
  closeBrowserRef.current = closeBrowser;

  const randomizeKit = async () => {
    if (generating.current) return;
    stopPreview();
    stopSpinAnimation();

    if (samples.length > 0) {
      const next = await runGeneration(report => generateRandomKit(samples, lockedFrom(kit), freshOptions(kitOptions), undefined, { onProgress: report }));
      if (!next) return;
      setKitResult(next);

      if (latest.current.autoPreview) {
        startPreview(next.kit);
      } else {
        // All pads start spinning simultaneously
        setSpinningPads(new Array(PAD_COUNT).fill(true));

        // Each pad gets a random duration up to 100ms
        for (let i = 0; i < PAD_COUNT; i++) {
          const duration = Math.floor(Math.random() * 70) + 30; // 30ms - 100ms
          const timerId = window.setTimeout(() => {
            setSpinningPads(prev => {
              const next = [...prev];
              next[i] = false;
              return next;
            });
          }, duration);
          spinTimerIds.current.push(timerId);
        }
      }
    }
  };

  // The Space shortcut must not start a generation while a scan or an export is running.
  randomizeRef.current = () => {
    if (isLoading || isExporting || usableCount === 0) return;
    void randomizeKit();
  };

  const rerollPad = async (index: number) => {
    if (generating.current) return;
    if (samples.length > 0 && !lockedPads[index]) {
      const next = await runGeneration(report => rerollSinglePad(samples, kit, index, freshOptions(kitOptions), kitResult.layout, { onProgress: report, lockedPads }));
      if (!next) return;
      setKitResult(next);
      setAudition(prev => ({ index, token: prev.token + 1 }));
    }
  };

  /**
   * These two change the pool the *next* kit is drawn from; they deliberately do not
   * re-roll the current one. They used to, so the toggle would not look inert — but the
   * feedback now sits right above them: the usable count and the per-type figures move
   * the instant either is clicked, without throwing away the kit you were listening to.
   *
   * A kit generated before the filter changed can therefore still hold a sample the
   * filter would now exclude. That is the intended trade: nothing is silently removed
   * from under you, and the next Generate applies the filter.
   */
  const toggleSkipLoops = (next: boolean) => setSkipLoops(next);

  const toggleSkipNonDrums = (next: boolean) => setSkipNonDrums(next);

  /**
   * Switches a whole type off. Regenerates immediately for the same reason the other
   * filters do — a toggle that changes nothing visible reads as broken — and the new set
   * is passed explicitly rather than read back from state, which would still hold the old
   * one this tick.
   */
  const toggleType = async (category: Category) => {
    if (generating.current) return;
    const next = new Set(disabledTypes);
    if (next.has(category)) {
      next.delete(category);
    } else {
      next.add(category);
    }
    setDisabledTypes(next);
    if (samples.length > 0) {
      const result = await runGeneration(report => generateRandomKit(samples, lockedFrom(kit), freshOptions({ ...kitOptions, disabledTypes: next }), undefined, { onProgress: report }));
      if (result) {
        setKitResult(result);
      }
    }
  };

  /** Same semantics as `toggleType`, for one kind: regenerates the unlocked pads with the new set passed explicitly. */
  const toggleKind = async (kind: SampleKind) => {
    if (generating.current) return;
    const next = new Set(disabledKinds);
    if (next.has(kind)) {
      next.delete(kind);
    } else {
      next.add(kind);
    }
    setDisabledKinds(next);
    if (samples.length > 0) {
      const result = await runGeneration(report => generateRandomKit(samples, lockedFrom(kit), freshOptions({ ...kitOptions, disabledKinds: next }), undefined, { onProgress: report }));
      if (result) {
        setKitResult(result);
      }
    }
  };

  const toggleLock = (index: number) => {
    if (generating.current) return;
    setLockedPads(prev => {
      const next = [...prev];
      next[index] = !next[index];
      return next;
    });
  };

  /** Kits the library fills before samples repeat, the on-screen kit included. */
  const fittingKits = isBatchOpen
    ? uniqueKitCount(samples, kitResult.layout, lockedFrom(kit), kitOptions)
    : 1;
  const batchCount = Math.min(batchSize, fittingKits);

  const buildBatch = (batchSize: number) =>
    runGeneration(report => buildBatchFor({
      kit, layout: kitResult.layout, exportName, exportedNames: exportedNames.current,
      samples, kitOptions, batchSize, prefix: kitPrefix, lockedPads,
      onKit: (done, total) => report(done, total, 'kits')
    }));

  /** `count` kits: the on-screen one, then count - 1 new ones. 1 is the plain single download. */
  const exportKit = async (count: number, asZip: boolean) => {
    if (generating.current || kit.every(s => s === null)) return;

    // Built before the confirm so the guard sums the real kits 2..n, not the on-screen kit
    // times the batch size. Trimming only shrinks, hence "at most".
    const batch = count > 1 ? await buildBatch(count) : null;
    if (count > 1 && !batch) return; // superseded by a newer generation
    // Separate downloads hold one bundle at a time, so the largest kit is what matters;
    // the zip holds every bundle at once, so it stays the sum.
    const kitBytes = batch ? batch.map(entry => kitSizeBytes(entry.kit)) : [kitSizeBytes(kit)];
    const bytes = batch && !asZip
      ? Math.max(...kitBytes)
      : kitBytes.reduce((total, size) => total + size, 0);
    if (bytes > SIZE_WARN_BYTES) {
      const proceed = window.confirm(
        `This export is at most ${formatMb(bytes)} of audio. Bundles are built in memory and may fail at this size. Continue?`
      );
      if (!proceed) return;
    }

    // Exported kits count as heard (not before the confirm: a cancelled batch was never shown).
    batch?.forEach(entry => { usedHistory.current = recordKit(usedHistory.current, entry.kit, samples, kitOptions); });

    setIsExporting(true);
    setError(null);
    setNotice(null);
    const onProgress = (done: number, total: number) => setExportProgress({ done, total });
    const names: string[] = [];

    try {
      let report;
      let emptyNote: string | null = null;
      if (batch) {
        emptyNote = emptyPadsNotice(batch);
        if (asZip) {
          report = await exportBatchKits(batch, kitPrefix, { trimSilence, onProgress });
          names.push(...batch.map(entry => entry.name));
        } else {
          const result = await exportBatchSeparately(batch, { trimSilence, onProgress });
          names.push(...result.downloaded);
          report = result.report;
          // Only the first separate batch of a session: the browser asks once per site, so repeating the hint is noise.
          if (!allowHintShown.current) {
            allowHintShown.current = true;
            setNotice(prev => [prev, `Downloaded ${result.downloaded.length} files. If your browser asked to allow multiple downloads, choose Allow; if files are missing, choose "One zip" in Batch Download.`].filter(Boolean).join(' '));
          }
        }
      } else {
        const single = uniqueKitName(exportName, exportedNames.current);
        report = await exportKitZip(kit, single, { trimSilence, onProgress });
        names.push(single);
        if (single !== exportName) {
          setNotice(`"${exportName}" was already exported this session, so this kit was saved as "${single}".`);
        }
      }
      // Recorded only after the export resolved: a failed one wrote no file, so its
      // names are still free.
      names.forEach(name => exportedNames.current.add(name));

      const trimNotes: string[] = [];
      if (report.trimFailures > 0) {
        trimNotes.push(`${report.trimFailures} sample(s) could not be trimmed and were exported unchanged.`);
      }
      if (report.trimSkipped > 0) {
        trimNotes.push(`${report.trimSkipped} sample(s) are in a format that cannot be trimmed (8-bit, 32-bit, more than two channels or unusual sample rate) and were exported unchanged.`);
      }
      if (emptyNote) trimNotes.push(emptyNote);
      if (trimNotes.length > 0) {
        // Appended, not replaced: the rename notice set above must survive.
        setNotice(prev => [prev, ...trimNotes].filter(Boolean).join(' '));
      }
    } catch (err) {
      console.error('Export failed:', err);
      // Files already downloaded by a failed separate export are real, so their names are taken;
      // a failed single or zip export wrote nothing and burns no name.
      if (err instanceof ExportError) err.downloaded.forEach(name => exportedNames.current.add(name));
      setError(
        err instanceof ExportError
          ? err.userMessage
          : 'Export failed. Nothing was downloaded. Details are in the browser console.'
      );
    } finally {
      setIsExporting(false);
      setExportProgress(null);
    }
  };

  const isEmpty = kit.every(s => s === null);
  const filledPads = kit.filter(Boolean).length;

  return (
    <div
      className="flex flex-col h-screen supports-[height:100dvh]:h-dvh w-screen bg-surface-darkest text-text-bright font-sans overflow-hidden"
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-darkest/90 backdrop-blur-sm border-2 border-dashed border-accent-yellow m-4 rounded-xl">
          <div className="text-center">
            <FolderUp className="w-16 h-16 text-accent-yellow mx-auto mb-4 animate-pulse" />
            <h2 className="text-2xl font-bold uppercase tracking-widest">Drop Sample Folders Here</h2>
            <p className="text-text-muted mt-2 text-sm uppercase tracking-wider">.wav and .aiff files</p>
          </div>
        </div>
      )}
      {/* Invisible while a drop is processed: it only swallows clicks so the state the scan
          will merge into cannot change under it. Progress lives in the pending folder rows
          and, for the duplicate check, under the Generate button. */}
      {isLoading && !isDragging && <div className="fixed inset-0 z-50 cursor-progress" aria-hidden="true" />}

      <header className='header-gradient flex items-center justify-between px-8 py-4 border-b border-border-dark shrink-0'>
        <div className='flex items-center gap-3'>
          {/* Decoration beside a heading that already names the app, so it carries an
              empty alt rather than a description. Same file as the favicon — width and
              height are set to stop the header shifting while it loads. */}
          <img
            src='/icon.png'
            alt=''
            width={32}
            height={32}
            className='w-8 h-8 shrink-0'
          />
          <h1 className='text-lg font-bold tracking-widest uppercase'>Kit Creator for Ableton Move</h1>
        </div>
        <div className='flex items-center gap-4'>
          <div className='hidden sm:block text-sm text-text-subtle uppercase tracking-wider'>
            Exports an .ablpresetbundle — copy it to your Move
          </div>
          <button
            ref={helpButtonRef}
            type='button'
            onClick={() => setIsHelpOpen(true)}
            className='flex items-center gap-1.5 px-3 py-1.5 bg-surface-pad hover:bg-surface-btn-hover border border-border-main hover:border-accent-yellow text-text-light hover:text-accent-yellow rounded text-sm font-semibold uppercase tracking-wider transition-all cursor-pointer'
            title='Open User Manual & Help'
            aria-label='Open User Manual'
          >
            <HelpCircle size={16} />
            <span>Help</span>
          </button>
        </div>
      </header>

      <main className='flex flex-col lg:flex-row flex-1 overflow-y-auto lg:overflow-hidden lg:[container-type:size]'>
        <aside className='w-full lg:w-auto lg:flex-[3_1_20rem] lg:min-w-80 lg:max-w-[36rem] bg-surface-panel border-b lg:border-b-0 lg:border-r border-border-dark p-6 flex flex-col lg:shrink lg:overflow-y-auto'>
          {/* Heading, drop zone, list and the count block are siblings of the sidebar on
              purpose, so the list is the only one that gives up room: it takes what is
              left and scrolls, and twenty folders can never push the sample count or the
              filters below the fold.

              Wrapping the first three in a `flex-1 min-h-0` block was the previous
              attempt. The block shrank below its own contents on a short window and the
              heading and drop zone painted over the count beneath; capping the list
              instead stopped the overlap but put the count off screen again. Only one of
              them may shrink, and it has to be the list. */}
          <h2 className='text-sm uppercase tracking-[0.2em] font-semibold text-text-subtle mb-4 shrink-0'>Source Folders</h2>
          {/* A line, not a drop zone. The whole window is the drop target — `handleDrop`
              sits on the app root — so a bordered box here only claimed vertical space
              the folder list wanted, while implying the drop had to land inside it. */}
          <PickSources onPick={processFiles} disabled={isLoading || isGenerating} />
          <div className='pad-folder-list mb-6 lg:flex-1 lg:min-h-[3.25rem] lg:overflow-y-auto -mr-2 pr-2'>
            <SourceFolderRows folders={sourceFolders} disabled={isGenerating || isLoading} onToggle={toggleFolders} onRemove={removeFolders} />
            {/* Mounted always, filled while a scan runs: a live region that appears together with its text is not reliably announced. */}
            <div role='status' className='sr-only'>
              {scanning.map(row => describeScanProgress(row.folder, row.files).announce).join('. ')}
            </div>
            {scanning.map(row => {
              const text = describeScanProgress(row.folder, row.files);
              return (
                <div key={`scan:${row.folder}`} className='space-y-2 mt-2'>
                  <div className='relative bg-surface-pad px-3 py-2 rounded overflow-hidden'>
                    <div className='flex items-center gap-2'>
                      {/* Same width as the Eye button of a real row, so the name does not shift on swap. */}
                      <span className='w-[15px] shrink-0' aria-hidden='true' />
                      <span className='text-sm truncate text-text-bright flex-1'>{row.folder}</span>
                    </div>
                    <div className='text-xs text-text-muted mt-0.5 pl-[23px]' aria-hidden='true'>{text.visible}</div>
                    <div className='scan-bar absolute left-0 right-0 bottom-0 h-0.5 bg-border-main' aria-hidden='true'>
                      <div className='scan-bar-fill h-full bg-accent-yellow' />
                    </div>
                  </div>
                </div>
              );
            })}
            {sourceFolders.length === 0 && scanning.length === 0 && (
              <div className='text-sm text-text-subtle text-center mt-4'>No folders loaded</div>
            )}
          </div>
          <div className='mt-auto shrink-0 space-y-2'>
            <div className='text-xs text-text-muted uppercase tracking-wider font-medium px-1'>
              {sourceFolders.length > 0 ? `${activeFoldersCount} folder(s) used` : 'Waiting for samples'}
            </div>
            <div className='p-4 bg-surface-card rounded-lg border border-border-dark space-y-3'>
              <div>
                <div className='flex justify-between text-sm mb-2 text-text-muted uppercase font-medium'>
                  <span className='flex items-center gap-2'>
                    Usable Samples
                    <button
                      type='button'
                      onClick={(e) => openBrowser(e.currentTarget)}
                      /* A generation in flight writes back the folder list it started with, undoing a disable. */
                      disabled={samples.length === 0 || isGenerating}
                      className='text-text-subtle hover:text-text-bright transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed'
                      title='Browse samples and disable the ones you do not want in kits'
                      aria-label='Edit usable samples'
                    >
                      <Pencil size={14} />
                    </button>
                  </span>
                  <span>{usableCount.toLocaleString()} / {samples.length.toLocaleString()}</span>
                </div>
                <div className='w-full bg-border-main h-1.5 rounded-full overflow-hidden'>
                  <div className='bg-accent-teal h-full transition-all' style={{ width: samples.length > 0 ? `${Math.round((usableCount / samples.length) * 100)}%` : '0%' }}></div>
                </div>
              </div>

              {/* Inside the card, between the count and the breakdown: both filters change
                  the number directly above them and the per-type figures directly below,
                  so this is the one place where cause and effect are both on screen.
                  Type matches the card's own rows — text-sm, uppercase, medium. */}
              <div className='pt-3 border-t border-border-dark space-y-1.5'>
                <label className='flex items-center gap-2 text-sm text-text-muted uppercase font-medium cursor-pointer'>
                  <input
                    type='checkbox'
                    checked={skipLoops}
                    onChange={(e) => toggleSkipLoops(e.target.checked)}
                    className='accent-accent-yellow w-3.5 h-3.5'
                  />
                  Skip loops{loopCount > 0 ? ` (${loopCount})` : ''}
                </label>
                <label className='flex items-center gap-2 text-sm text-text-muted uppercase font-medium cursor-pointer'>
                  <input
                    type='checkbox'
                    checked={skipNonDrums}
                    onChange={(e) => toggleSkipNonDrums(e.target.checked)}
                    className='accent-accent-yellow w-3.5 h-3.5'
                  />
                  Skip non-drums{nonDrumCount > 0 ? ` (${nonDrumCount})` : ''}
                </label>
              </div>

              {samples.length > 0 && (
                <div className='pt-3 border-t border-border-dark space-y-1.5'>
                  <div className='text-xs text-text-muted uppercase tracking-wider font-medium mb-2'>
                    Breakdown by Type
                  </div>
                  <div className='flex flex-col space-y-1.5'>
                    {BREAKDOWN_ROWS.map(cat => {
                      const { usable, total } = categoryStats[cat];
                      const label = BREAKDOWN_LABELS[cat] ?? cat;
                      const isOff = disabledTypes.has(cat);
                      const kinds = KIND_LIST_ROWS.includes(cat) ? kindCounts[cat] ?? [] : [];
                      const hasKinds = kinds.length >= 2;
                      const kindsOpen = kindListOpen[cat] ?? false;
                      return (
                        <div key={cat} className='flex flex-col space-y-1'>
                        <div
                          // The same custom property the pads set, so a row and the pads
                          // it feeds are the one colour rather than two lists to keep in
                          // step. CHH carries generic hats and Perc carries crashes here
                          // exactly as they do on a pad, because both read the pool.
                          style={{ '--category-accent': categoryAccent(cat) } as React.CSSProperties}
                          className={`flex justify-between items-center gap-2 text-sm uppercase font-medium ${isOff ? 'opacity-50' : ''}`}
                          title={cat === 'CHH'
                            ? 'Hats with no open/closed qualifier are treated as closed hats'
                            : cat === 'Perc'
                              ? 'Crashes are drawn from the percussion pool'
                              : undefined}
                        >
                          <div className='flex items-center gap-2 min-w-0'>
                            {hasKinds && (
                              <button
                                type='button'
                                onClick={() => setKindListOpen(prev => ({ ...prev, [cat]: !kindsOpen }))}
                                aria-expanded={kindsOpen}
                                aria-controls={`kinds-${cat}`}
                                className='text-text-subtle hover:text-text-bright transition-colors shrink-0 cursor-pointer'
                                title={kindsOpen ? `Hide the ${label} kinds` : `Show the ${label} kinds`}
                                aria-label={`${label} kinds`}
                              >
                                {kindsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              </button>
                            )}
                            <button
                              type='button'
                              onClick={() => toggleType(cat)}
                              disabled={(total === 0 && !isOff) || isGenerating}
                              aria-pressed={!isOff}
                              className='text-text-subtle hover:text-text-bright transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer'
                              title={isOff ? `Use ${label} samples again` : `Leave ${label} samples out of every kit`}
                              aria-label={`Include ${label}`}
                            >
                              {isOff ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                            {/* Tinted only when the row has samples: a type the library
                                does not hold should read as absent, not as available. */}
                            <span className={`truncate ${total > 0 ? 'category-ink' : 'text-text-muted-dark opacity-50'}`}>
                              {label}
                            </span>
                          </div>
                          <span className={`shrink-0 ${usable > 0 ? 'text-text-bright' : 'text-text-muted-dark opacity-50'}`}>
                            {usable.toLocaleString()} / {total.toLocaleString()}
                          </span>
                        </div>
                        {hasKinds && kindsOpen && (
                          <ul id={`kinds-${cat}`} style={{ '--category-accent': categoryAccent(cat) } as React.CSSProperties} className='pl-6 flex flex-col space-y-1' aria-label={`${label} kinds`}>
                            {kinds.map(k => <KindRow key={k.kind} entry={k} isOff={disabledKinds.has(k.kind)} busy={isGenerating || isOff} onToggle={() => toggleKind(k.kind)} />)}
                          </ul>
                        )}
                        </div>
                      );
                    })}
                  </div>
                  {skippedDuplicates > 0 && (
                    <div className='pt-2 text-xs text-text-muted uppercase tracking-wider font-medium'>
                      Skipped duplicates: {skippedDuplicates.toLocaleString()}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </aside>

        <section className='w-full bg-surface-darkest flex flex-col items-center justify-center gap-6 p-4 sm:p-6 lg:w-auto lg:flex-[1_1_calc(100cqh-4.5rem)] lg:min-h-0 lg:min-w-0'>
          {/* The grid sizes itself to the smaller of the stage's two dimensions, so it is
              never cut off on a short window and keeps growing on a large one. The old
              fixed 700px square did both wrongly.

              The stage gets its height two different ways on purpose. Side by side with
              the sidebars it takes the row's leftover height (`lg:flex-1`). Stacked, the
              page scrolls and there IS no leftover height — `flex-1` there resolved to
              32px while the stage kept its minimum, so the grid painted straight over the
              sidebar. Below `lg` the section is content-sized and the stage carries its
              own minimum instead. */}
          <div className='pad-stage w-full min-h-[min(86vw,60vh)] lg:flex-1 lg:min-h-0 grid place-items-center'>
            <div className='pad-grid grid grid-cols-4 grid-rows-4 gap-2 sm:gap-3'>
              {DISPLAY_INDICES.map((index) => (
                <Pad
                  key={index}
                  index={index}
                  sample={kit[index]}
                  expectedCategory={kitResult.layout.roles[index]}
                  chokeGroup={chokeGroups[index] ?? null}
                  isLocked={lockedPads[index]}
                  isBusy={isGenerating}
                  onToggleLock={() => toggleLock(index)}
                  onExclude={handleExcludeSample}
                  onEdit={(padIndex, opener) => openBrowser(opener, padIndex)}
                  onReroll={rerollPad}
                  auditionToken={audition.index === index ? audition.token : 0}
                  isSpinning={spinningPads[index]}
                />
              ))}
            </div>
          </div>

          <Toast
            isVisible={showWarning}
            unavailableRoles={kitResult.unavailableRoles}
            substitutedCount={kitResult.substituted.length}
            emptyCount={kitResult.empty.length}
            onClose={dismissWarning}
          />

          <div className='relative flex items-center gap-3 sm:gap-4 flex-wrap justify-center'>
            {/* Only appears once a check has run past PROGRESS_DELAY_MS; absolutely placed so
                it never moves the grid. */}
            <div role='status' className='pointer-events-none absolute top-full left-0 right-0 mt-2 text-sm text-text-muted uppercase tracking-wider text-center'>
              {checkProgress?.kind === 'pads' && `Checking samples ${checkProgress.done} / ${checkProgress.total}`}
            </div>
            <button
              onClick={randomizeKit}
              data-generate
              className='px-8 py-3 bg-accent-yellow text-text-inverse font-bold uppercase text-sm tracking-widest rounded-full hover:brightness-110 transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-[0_0_24px_var(--accent-yellow-glow)] cursor-pointer'
              disabled={usableCount === 0 || isGenerating}
            >
              Generate Random Kit
            </button>
            <div className='flex items-center gap-3'>
              <button
                ref={previewButtonRef}
                onClick={previewKit}
                disabled={isEmpty || isGenerating}
                className='px-6 py-3 bg-surface-pad border border-border-main hover:border-accent-teal text-text-bright hover:text-accent-teal font-bold uppercase text-sm tracking-widest rounded-full transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer flex items-center gap-2'
                title={isPreviewing ? 'Stop preview' : 'Preview each pad in sequence'}
                aria-label={isPreviewing ? 'Stop previewing kit' : 'Preview kit'}
              >
                {isPreviewing ? <Square size={14} className='fill-current' /> : <Play size={14} className='fill-current' />}
                <span>{isPreviewing ? 'Stop Preview' : 'Preview Kit'}</span>
              </button>
              <label className='flex items-center gap-2 text-sm text-text-muted hover:text-text-bright uppercase tracking-wider cursor-pointer select-none'>
                <input
                  type='checkbox'
                  checked={autoPreview}
                  onChange={(e) => toggleAutoPreview(e.target.checked)}
                  aria-label='Auto Preview'
                  title='Preview each new kit automatically'
                  className='accent-accent-teal w-4 h-4 cursor-pointer'
                />
                Auto
              </label>
              <label ref={quickLabelRef} className='flex items-center gap-2 text-sm text-text-muted hover:text-text-bright uppercase tracking-wider cursor-pointer select-none'>
                <input
                  type='checkbox'
                  checked={quickPreview}
                  onChange={(e) => { setQuickPreview(e.target.checked); saveQuickPreview(e.target.checked); }}
                  aria-label='Quick preview'
                  title='Shorter gap between pads; each pad cuts off the previous one'
                  className='accent-accent-teal w-4 h-4 cursor-pointer'
                />
                Quick
              </label>
            </div>
          </div>
        </section>

        <aside className='w-full lg:w-80 bg-surface-panel border-t lg:border-t-0 lg:border-l border-border-dark p-6 flex flex-col shrink-0 lg:overflow-y-auto'>
          <h2 className='text-sm uppercase tracking-[0.2em] font-semibold text-text-subtle mb-6'>Preset Settings</h2>
          <div className='space-y-6'>
            <div className='space-y-2' role='group' aria-labelledby='preset-name-label'>
              <div className='flex justify-between items-center'>
                <span id='preset-name-label' className='text-sm text-text-muted uppercase'>Preset Name</span>
                <button
                  type='button'
                  onClick={() => {
                    suffixSettled.current = true;
                    setKitSuffix(generateKitName('').suffix);
                  }}
                  className='text-sm text-accent-yellow hover:brightness-125 transition-all flex items-center gap-1 cursor-pointer'
                >
                  <RefreshCw size={14} /> Randomize Suffix
                </button>
              </div>
              <div className='flex gap-2 items-center'>
                <input
                  type='text'
                  value={kitPrefix}
                  onChange={(e) => {
                    // The field is shown uppercase; store what is shown.
                    setKitPrefix(e.target.value.toUpperCase());
                    setPrefixEdited(true);
                  }}
                  className='w-1/2 bg-surface-pad border border-border-main rounded px-3 py-2 text-sm focus:border-accent-yellow outline-none text-text-bright uppercase'
                  placeholder='PRE'
                  maxLength={PREFIX_LENGTH}
                  aria-label='Preset name prefix'
                />
                <span className='text-text-muted-dark'>-</span>
                <input
                  type='text'
                  value={kitSuffix}
                  onChange={(e) => {
                    suffixSettled.current = true;
                    setKitSuffix(e.target.value);
                  }}
                  className='w-1/2 bg-surface-pad border border-border-main rounded px-3 py-2 text-sm focus:border-accent-yellow outline-none text-text-bright'
                  placeholder='SUFFIX'
                  maxLength={12}
                  aria-label='Preset name suffix'
                />
              </div>
              <div className='text-sm text-text-subtle font-mono truncate' title={exportName}>
                {exportName}
              </div>
            </div>

            <div>
              <label className='flex items-center gap-2 text-sm text-text-muted uppercase cursor-pointer'>
                <input
                  type='checkbox'
                  checked={trimSilence}
                  onChange={(e) => setTrimSilence(e.target.checked)}
                  className='accent-accent-yellow w-4 h-4'
                />
                Trim silence (start &amp; end)
              </label>
              <p className='text-sm leading-snug text-text-subtle'>
                Cuts anything below -60 dBFS from each end. Applied on export only — pads
                always play the untrimmed sound.
              </p>
            </div>

            {/* Directly under Trim Silence, the export setting both buttons share. */}
            <div className='space-y-2'>
              {checkProgress?.kind === 'kits' && !isBatchOpen && (
                <div className='text-sm text-text-muted uppercase tracking-wider text-center'>
                  Kit {Math.min(checkProgress.done + 1, checkProgress.total)} of {checkProgress.total}
                </div>
              )}
              <button
                onClick={() => exportKit(1, false)}
                disabled={isEmpty || isExporting || isGenerating}
                className='w-full py-3.5 bg-surface-solid text-text-inverse font-bold uppercase text-sm tracking-[0.2em] rounded flex items-center justify-center gap-2 hover:bg-surface-solid-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
              >
                {isExporting && !isBatchOpen && <Loader2 className='w-4 h-4 animate-spin' />}
                {isExporting && !isBatchOpen ? 'Building Bundle…' : 'Download Kit'}
              </button>
              <button
                ref={batchButtonRef}
                onClick={() => setIsBatchOpen(true)}
                disabled={isEmpty || isExporting || isGenerating}
                className='w-full py-3 border border-border-main text-text-bright font-bold uppercase text-sm tracking-[0.2em] rounded hover:bg-surface-btn-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
              >
                Batch Download
              </button>
            </div>

            <div className='pt-6 border-t border-border-dark space-y-1.5'>
              <div className='flex justify-between text-sm'><span>Layout</span><span className='text-accent-yellow'>{kitResult.layout.label}</span></div>
              <div className='flex justify-between text-sm'><span>Filled Pads</span><span className='text-accent-yellow'>{filledPads} / {PAD_COUNT}</span></div>
              <div className='flex justify-between text-sm'><span>Source Audio</span><span className='text-accent-yellow'>{formatMb(kitSizeBytes(kit))}</span></div>
              <div className='flex justify-between text-sm'><span>Grid ID</span><span className='text-accent-yellow font-mono'>{kitResult.layout.id}</span></div>
              <p className='text-sm text-text-subtle pt-3 leading-relaxed'>
                The grid is built from the categories this library actually holds. Kits
                sharing a Grid ID lay their pads out identically, so one can replace the
                other on the device. The exported name carries the column half of the ID
                {kitResult.layout.id !== kitResult.layout.columnsId
                  ? ` (${kitResult.layout.columnsId}) — the top row is left off to fit the display on the device.`
                  : '.'}
              </p>
            </div>
          </div>

          {/* Messages stack up (notices are appended), so each box wraps long text, caps its height and can be dismissed. */}
          <div role='alert'>
          {error && (
            <div
              className='mt-6 flex items-start gap-2 text-sm text-danger-text border border-danger-border bg-danger-bg rounded px-3 py-2'
            >
              <div className='flex-1 min-w-0 max-h-40 overflow-y-auto break-words'>{error}</div>
              <button
                type='button'
                onClick={() => setError(null)}
                aria-label='Dismiss error message'
                title='Dismiss'
                className='shrink-0 -mr-1 p-0.5 rounded opacity-80 hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 cursor-pointer'
              >
                <X size={14} />
              </button>
            </div>
          )}
          </div>
          <div role='status'>
          {notice && (
            <div
              className='mt-6 flex items-start gap-2 text-sm text-warning-amber border border-warning-border bg-warning-bg rounded px-3 py-2'
            >
              <div className='flex-1 min-w-0 max-h-40 overflow-y-auto break-words'>{notice}</div>
              <button
                type='button'
                onClick={() => setNotice(null)}
                aria-label='Dismiss notice'
                title='Dismiss'
                className='shrink-0 -mr-1 p-0.5 rounded opacity-80 hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 cursor-pointer'
              >
                <X size={14} />
              </button>
            </div>
          )}
          </div>

        </aside>
      </main>

      {isBrowserOpen && (
        <SampleBrowser
          dialogRef={browserDialogRef}
          samples={samples}
          kitOptions={kitOptions}
          usableCount={usableCount}
          onToggleExcluded={toggleSampleExcluded}
          onClose={() => void closeBrowser()}
          pad={browserPad === null ? undefined : {
            index: browserPad,
            sampleId: kit[browserPad]?.id ?? null,
            onPick: sample => void closeBrowser(sample)
          }}
        />
      )}

      {isBatchOpen && (
        <div className='fixed inset-0 z-50 flex items-center justify-center bg-overlay-strong backdrop-blur-md p-4 overflow-y-auto'>
          <div
            ref={batchDialogRef}
            role='dialog'
            aria-modal='true'
            aria-labelledby='batch-dialog-title'
            tabIndex={-1}
            className='bg-surface-modal border border-border-main rounded-2xl max-w-md w-full flex flex-col shadow-2xl overflow-hidden outline-none'
          >
            <div className='flex items-center justify-between px-6 py-5 border-b border-border-dark bg-surface-modal-header shrink-0'>
              <h2 id='batch-dialog-title' className='text-base font-bold uppercase tracking-widest text-text-bright'>Batch Download</h2>
              <button
                type='button'
                onClick={() => setIsBatchOpen(false)}
                disabled={isExporting || isGenerating}
                className='text-text-muted hover:text-text-bright p-1.5 rounded-lg hover:bg-surface-btn-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed'
                aria-label='Close batch download'
              >
                <X size={20} />
              </button>
            </div>
            <div className='p-6 space-y-5'>
              <div className='space-y-2'>
                <div className='flex justify-between items-center'>
                  <label htmlFor='batch-size' className='text-sm text-text-muted uppercase'>Most kits</label>
                  <span className='text-sm text-accent-yellow font-bold'>{batchSize} Kit{batchSize !== 1 ? 's' : ''}</span>
                </div>
                <input
                  id='batch-size'
                  type='range'
                  min={BATCH_MIN}
                  max={BATCH_MAX}
                  value={batchSize}
                  disabled={isExporting}
                  onChange={(e) => { const n = parseInt(e.target.value); setBatchSize(n); saveBatchSize(n); }}
                  className='w-full accent-accent-yellow'
                />
                <p className='text-sm leading-snug text-text-subtle'>
                  {batchCount > 1
                    ? `Downloads the kit on screen, then ${batchCount - 1} new random kit${batchCount - 1 !== 1 ? 's' : ''}. Locked pads stay the same in all.`
                    : 'Downloads only the kit on screen.'}
                  {fittingKits < batchSize && ` Your samples fill ${fittingKits} kit${fittingKits !== 1 ? 's' : ''} before every category has to repeat, so no more are made.`}
                </p>
              </div>
              <fieldset className='space-y-2' disabled={isExporting}>
                <legend className='text-sm text-text-muted uppercase mb-1'>Download as</legend>
                <label className='flex items-center gap-2 text-sm text-text-muted uppercase cursor-pointer'>
                  <input type='radio' name='batch-format' checked={!batchAsZip} onChange={() => setBatchAsZip(false)} className='accent-accent-yellow w-4 h-4' />
                  Individual files
                </label>
                <label className='flex items-center gap-2 text-sm text-text-muted uppercase cursor-pointer'>
                  <input type='radio' name='batch-format' checked={batchAsZip} onChange={() => setBatchAsZip(true)} className='accent-accent-yellow w-4 h-4' />
                  One zip
                </label>
                <p className='text-sm leading-snug text-text-subtle'>
                  Individual files: one .ablpresetbundle per kit. The browser may ask once to allow multiple downloads.
                </p>
              </fieldset>
              {(checkProgress?.kind === 'kits' || (isExporting && exportProgress && exportProgress.total > 1)) && (() => {
                const p = checkProgress?.kind === 'kits' ? checkProgress : exportProgress!;
                return (
                  <div role='status' className='text-sm text-text-muted uppercase tracking-wider text-center'>
                    Kit {Math.min(p.done + 1, p.total)} of {p.total}
                  </div>
                );
              })()}
              <button
                onClick={async () => { await exportKit(batchCount, batchAsZip); setIsBatchOpen(false); }}
                /* A drop still scanning ends in a new generation, which would cancel the batch without a word. */
                disabled={isEmpty || isExporting || isGenerating || isLoading}
                className='w-full py-3.5 bg-surface-solid text-text-inverse font-bold uppercase text-sm tracking-[0.2em] rounded flex items-center justify-center gap-2 hover:bg-surface-solid-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
              >
                {(isExporting || isGenerating) && <Loader2 className='w-4 h-4 animate-spin' />}
                {isExporting || isGenerating ? 'Building Bundles…' : `Download ${batchCount} Kit${batchCount !== 1 ? 's' : ''}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {isHelpOpen && (
        <div className='fixed inset-0 z-50 flex items-center justify-center bg-overlay-strong backdrop-blur-md p-4 overflow-y-auto'>
          <div
            ref={helpDialogRef}
            role='dialog'
            aria-modal='true'
            aria-labelledby='help-dialog-title'
            tabIndex={-1}
            className='bg-surface-modal border border-border-main rounded-2xl max-w-3xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden outline-none'
          >
            {/* Modal Header */}
            <div className='flex items-center justify-between px-6 sm:px-8 py-5 border-b border-border-dark bg-surface-modal-header shrink-0'>
              <div className='flex items-center gap-3'>
                <HelpCircle size={24} className='text-accent-yellow' />
                <h2 id='help-dialog-title' className='text-base sm:text-lg font-bold uppercase tracking-widest text-text-bright'>Kit Creator for Ableton Move — User Manual</h2>
              </div>
              <button
                type='button'
                onClick={() => setIsHelpOpen(false)}
                className='text-text-muted hover:text-text-bright p-1.5 rounded-lg hover:bg-surface-btn-hover transition-colors cursor-pointer'
                aria-label='Close manual'
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Content Body */}
            <div ref={helpBodyRef} tabIndex={0} className='p-6 sm:p-8 overflow-y-auto space-y-7 text-sm sm:text-base text-text-lighter leading-relaxed outline-none'>
              <div className='text-xs font-bold uppercase tracking-[0.25em] text-text-subtle border-b border-border-dark pb-1.5'>Using the app</div>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>1. Overview</h3>
                <p>
                  Kit Creator for Ableton Move automatically turns your drum sample collections into hardware-ready Ableton Move preset bundles (<code className='bg-surface-code px-2 py-0.5 rounded text-accent-yellow font-mono text-sm'>.ablpresetbundle</code>). Drop sample folders, customize pad mappings, and export a bundle you can upload to your hardware. Sections 2 to 4 explain how to use the page; sections 5 and 6 explain how kits are made and which samples are used.
                </p>
              </section>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>2. Adding Sample Folders</h3>
                <ul className='list-disc pl-6 space-y-2 text-text-light'>
                  <li><strong className='text-text-bright'>Drag & Drop:</strong> Drag any sample folder directly onto the app window.</li>
                  <li><strong className='text-text-bright'>Pick folders / Pick files:</strong> No drag and drop, for instance on a phone? Use the buttons above the folder list. Pick folders opens your system's folder picker and loads the folder you choose, with its subfolders, exactly like a drop. If your browser only lets you pick files, use Pick files: loose files are grouped into a Dropped Files folder (a later pick or drop of other loose files becomes Dropped Files 2).</li>
                  <li><strong className='text-text-bright'>Supported Formats:</strong> Accepts uncompressed <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>.wav</code> and <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>.aiff</code> audio files. A file whose content is not what its name says (a renamed MP3, an empty file) is left out.</li>
                  <li><strong className='text-text-bright'>Duplicate Protection:</strong> A folder whose name is already in your list is skipped, even if it comes from a different pack, and a notice names what was skipped.</li>
                  <li><strong className='text-text-bright'>Collections:</strong> A folder that holds several separate packs (Kit 1, Kit 2, ...) is listed as a parent with its sub-packs underneath. Tick the parent to use all of them, or tick only the sub-packs you want to mix. The parent's eye looks half-filled when only some are on; clicking it then turns all on. The cross on the parent removes the whole collection, on a sub-pack just that one. A folder made of Kicks, Snares, FX and similar folders is one pack and is not split.</li>
                  <li><strong className='text-text-bright'>Sample Browser:</strong> The pencil next to Usable Samples opens every loaded sample by type and kind, hat pairs first. Click a sample or use the cursor keys to hear it, Space plays it again, and X (or the small ban icon) leaves it out of kit generation; press X again to bring it back. Close the browser (Esc) and any pad holding a sample you disabled gets a new one.</li>
                  <li><strong className='text-text-bright'>Hide a Folder:</strong> The eye icon next to a loaded folder takes it out of the pool without unloading it. The kit re-rolls immediately without those samples, the folder dims in the list, and the eye brings it straight back — handy for auditioning one pack against another. Locked pads keep what they are holding even if its folder is hidden.</li>
                  <li><strong className='text-text-bright'>Remove a Folder:</strong> The cross unloads it for good. Hiding is the reversible one.</li>
                </ul>
              </section>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>3. 4×4 Pad Grid & Controls</h3>
                <ul className='list-disc pl-6 space-y-2 text-text-light'>
                  <li><strong className='text-text-bright'>Keyboard Hotkeys:</strong> Play pads instantly with row keys:
                    <div className='grid grid-cols-4 gap-1.5 max-w-sm text-sm font-mono text-accent-yellow mt-2 bg-surface-pad p-3 rounded-lg border border-border-main text-center font-bold'>
                      <div>1 2 3 4</div>
                      <div>Q W E R</div>
                      <div>A S D F</div>
                      <div>Z X C V</div>
                    </div>
                  </li>
                  <li><strong className='text-text-bright'>Space:</strong> Generates a new kit from anywhere on the page, except while you are typing in a field, another button or link has focus (Space then activates it) or the manual is open.</li>
                  <li><strong className='text-text-bright'>Bottom Bar:</strong> Three buttons on each pad. <code className='text-accent-yellow font-mono'>Edit</code> opens the sample browser to choose this pad's sample, <code className='text-accent-yellow font-mono'>Shuffle</code> picks another sample for this pad (a closed hat brings its open partner to the pad beside it), <code className='text-accent-yellow font-mono'>Lock</code> holds the sample across re-rolls.</li>
                  <li><strong className='text-text-bright'>Choosing a Sample:</strong> In the browser opened from a pad, cursor keys move and play, and <code className='text-accent-yellow font-mono'>Enter</code> or a double-click puts the sample on the pad. A sample that is already on another pad swaps places with this one, and a lock moves with its sample. <code className='text-accent-yellow font-mono'>X</code> leaves a sample out of every kit or brings it back.</li>
                  <li><strong className='text-text-bright'>Exclude Sample:</strong> Click the ban icon in the sample name row to exclude a sample from future kit rolls.</li>
                  <li><strong className='text-text-bright'>Preview Kit:</strong> Plays every pad in order, 750ms apart (350ms with the Quick switch, which also cuts each pad off at the next), so you can hear the whole kit without clicking sixteen times. Clicking anywhere, pressing any key, or hitting the button again stops it.</li>
                  <li><strong className='text-text-bright'>Auto:</strong> Ticking this runs that preview automatically after each Generate Random Kit, so rolling through kits is a listening job rather than a clicking one.</li>
                  <li><strong className='text-text-bright'>Pad Colours:</strong> Each pad is tinted by the category it holds — one hue each for kick, snare, clap, closed hat, open hat, percussion and other. The Breakdown by Type rows use the same hues, so a grid can be read at a glance without reading a word.</li>
                </ul>
              </section>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>4. Settings & Downloading</h3>
                <ul className='list-disc pl-6 space-y-2 text-text-light'>
                  <li><strong className='text-text-bright'>Preset Name:</strong> The name is a folder prefix, the Grid ID, and a random suffix — <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>MKT-ksho-Vibe</code>. Type your own prefix or suffix and it is kept; Randomize Suffix rolls a new one.</li>
                  <li><strong className='text-text-bright'>Skip Loops / Skip Non-Drums:</strong> Two tick boxes in the Usable Samples card. They leave files out of the next kit; how they decide is in section 6.</li>
                  <li><strong className='text-text-bright'>When Filters Apply:</strong> Skip Loops and Skip Non-Drums change what the <em>next</em> kit is built from. The counts above them update straight away, but the kit on screen is left alone — nothing is taken off a pad you are listening to. Hit Generate to apply them.</li>
                  <li><strong className='text-text-bright'>Disable a Type:</strong> Each row of the Breakdown by Type card has an eye icon. Switching a type off leaves every sample of it out of generation, exactly like disabling a source folder, and the grid drops that column. Closed hats take generic hats with them, and percussion takes crashes.</li>
                  <li><strong className='text-text-bright'>Disable a Kind:</strong> Kick, snare, clap and percussion rows open a list of the finer sound types the library holds (toms, shakers, bells, chimes, rimshots, rides and so on), each with its own eye icon, so "no toms" is one click. The lists stay closed until you open them. Switching a kind off regenerates the unlocked pads straight away; locked pads keep their sample.</li>
                  <li><strong className='text-text-bright'>Trim Silence:</strong> Tick box above the download buttons, on by default. Turn it off to keep every sample's audio exactly as it is. <strong>It only happens on export</strong> — the pads always play the untrimmed sound (AIFF files through a WAV copy made in the page), and nothing on disk is ever modified. What it does to the audio is in section 6.</li>
                  <li><strong className='text-text-bright'>Download Kit / Batch Download:</strong> Download Kit saves the kit on screen. Batch Download opens a dialog where you pick up to 10 kits: the kit on screen plus new randomized ones. You get fewer if your samples run out: it stops at the number of kits they fill before every category has to repeat (see section 5). By default each kit downloads as its own <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>.ablpresetbundle</code> file, one after another; your browser may ask once to allow multiple downloads, so choose Allow. Choose One zip to get a single zip archive instead.</li>
                  <li><strong className='text-text-bright'>Device Transfer:</strong> Each exported <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>.ablpresetbundle</code> is a single file, not a folder: upload it to your Ableton Move. If you chose One zip, unzip it first.</li>
                </ul>
              </section>

              <div className='text-xs font-bold uppercase tracking-[0.25em] text-text-subtle border-b border-border-dark pb-1.5'>How kits are made</div>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>5. How a Kit Is Built</h3>
                <ul className='list-disc pl-6 space-y-2 text-text-light'>
                  <li><strong className='text-text-bright'>Hardware Note Mapping:</strong> Pad 1 (bottom-left) to Pad 16 (top-right) map to MIDI notes 36–51, matching Ableton Move hardware.</li>
                  <li><strong className='text-text-bright'>Grid ID:</strong> A short fingerprint of the pad layout, one letter per column: <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>k</code> kick, <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>s</code> snare, <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>c</code> clap, <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>h</code> closed hat, <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>o</code> open hat, <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>p</code> percussion, <code className='text-text-bright font-mono text-sm bg-surface-code px-1.5 py-0.5 rounded'>x</code> other. Two kits sharing an ID lay their pads out identically, so one drum rack can replace another on the device without relearning where anything sits. The panel shows the full ID, including the shared top row after an underscore; the exported name carries the column half, which is what fits on the Move's display.</li>
                  <li><strong className='text-text-bright'>Choke Groups:</strong> When a kit has both closed and open hats, all its hats cut each other (Choke 1). Crashes and rides never choke.</li>
                  <li><strong className='text-text-bright'>When a Pool Runs Dry:</strong> A pad whose own category is exhausted takes the nearest sound rather than the next one down some list. Snares and claps cover for each other, the two hats cover for each other, percussion and other cover for each other, and a kick is the last resort for every role but its own. An open-hat pad reaches for closed hats first.</li>
                  <li><strong className='text-text-bright'>Percussion &amp; Other:</strong> These keep separate columns and separate rows, but a pad asking for either draws from both, weighted by how much of each is left — so a library heavy on unclassified samples still fills its percussion pads.</li>
                  <li><strong className='text-text-bright'>Fresh Samples First:</strong> Each new kit draws samples that earlier kits on this page have not used before it reuses one, per category. With 12 kicks and 4 kick pads, three kits in a row have different kicks and the fourth starts over. The page forgets this when you close it. Batch Download stops at the number of kits that fit before every category has to repeat (set by the category that can fill the most kits), so a category with fewer samples reuses some in the later kits of the batch.</li>
                  <li><strong className='text-text-bright'>Variety:</strong> Percussion and crash pads hold at most two of the same kind (two shakers, not five) while other kinds are available. It is a preference only: a library with nothing else still fills every pad.</li>
                  <li><strong className='text-text-bright'>Hat Pairs:</strong> When a closed hat and an open hat share a name apart from the hat words and numbers (<code>BlockPatrol-Hat</code> and <code>BlockPatrol-HatOpn</code>), a closed hat drawn onto a pad puts its open partner on the open-hat pad directly to its right. Closed hats are still drawn at random, and a locked open-hat pad is left alone. A partner already used in an earlier kit is skipped, so no open hat plays twice while others are unheard. Shared prefixes such as <code>DJP_</code> on many files do not count as pairs.</li>
                </ul>
              </section>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>6. How Samples Are Sorted & Filtered</h3>
                <ul className='list-disc pl-6 space-y-2 text-text-light'>
                  <li><strong className='text-text-bright'>Skip Loops:</strong> Leaves out files marked as loops: "loop" in the file or folder name, or a bar count or a tempo like 128bpm in the file name. A file that says "break" or "breakbeat" in its own name also counts, but only if it could not be categorised — a snare called "Break Snare" is still a snare, and a pack named "Breaks Vol 2" keeps all of its one-shots.</li>
                  <li><strong className='text-text-bright'>Skip Non-Drums:</strong> Leaves out uncategorised files that look like effects, vocals, scratches or melodic material, and anything sitting in an Extras, Imported or Misc folder. Only ever applies to files the app could not categorise, so a sample called "Bass Kick" is unaffected.</li>
                  <li><strong className='text-text-bright'>Trim Silence:</strong> Trims leading and trailing silence (&lt; -60 dBFS) and re-encodes at the original sample rate and bit depth. Whether trimming is on or off, WAV metadata chunks (tags, loop points, embedded notes) are removed on export, since the Move cannot use them.</li>
                </ul>
              </section>

              <div className='text-xs font-bold uppercase tracking-[0.25em] text-text-subtle border-b border-border-dark pb-1.5'>About</div>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>7. Privacy</h3>
                <p>
                  <strong className='text-text-bright'>Your samples never leave your computer.</strong> There is no
                  server and no upload: the files are read, categorised, trimmed and packaged
                  into a zip by your browser, and the finished bundle is handed straight back to
                  your downloads folder. Closing the tab is all it takes to clear it — nothing
                  was stored anywhere else except two interface settings (the Quick preview tick and the batch amount), which your browser keeps in its local storage.
                </p>
                <p className='text-text-subtle'>
                  The one exception is ordinary web analytics: Cloudflare Web Analytics and Vercel
                  Web Analytics count visits (page views, referrer, country, browser, device type
                  and load timings), the same as any website. Your samples, your kits and your file names
                  never leave the page.
                </p>
              </section>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>8. Source Code &amp; Contact</h3>
                <ul className='list-disc pl-6 space-y-2 text-text-light'>
                  <li>
                    <strong className='text-text-bright'>Repository:</strong>{' '}
                    <a
                      href='https://github.com/Nipheon/kitCreatorMove'
                      target='_blank'
                      rel='noopener noreferrer'
                      className='text-accent-yellow hover:underline font-medium'
                    >
                      github.com/Nipheon/kitCreatorMove
                    </a>{' '}
                    — the whole app, under the BSD Zero Clause licence: do what you like
                    with it, no attribution needed. The one exception is the drum icon (see Thank You) and the
                    images made from it: icon.png, icon-32.png, icon-180.png and og-image.png.
                  </li>
                  <li>
                    <strong className='text-text-bright'>Bugs and ideas:</strong>{' '}
                    <a
                      href='https://github.com/Nipheon/kitCreatorMove/issues'
                      target='_blank'
                      rel='noopener noreferrer'
                      className='text-accent-yellow hover:underline font-medium'
                    >
                      open an issue
                    </a>
                    . A sample pack that lays out oddly is the most useful kind of report —
                    the folder names alone usually explain it.
                  </li>
                  <li>
                    <strong className='text-text-bright'>Contact:</strong>{' '}
                    <a
                      href='mailto:uuemoswsq@mozmail.com'
                      className='text-accent-yellow hover:underline font-mono text-sm'
                    >
                      uuemoswsq@mozmail.com
                    </a>
                  </li>
                </ul>
              </section>

              <section className='space-y-2.5'>
                <h3 className='text-sm sm:text-base font-bold uppercase tracking-wider text-accent-yellow'>9. Thank You</h3>
                <p className='text-text-light'>
                  Special thanks to{' '}
                  <a
                    href='https://github.com/klingklangmatze/drum-kit-generator'
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-accent-yellow hover:underline font-medium'
                  >
                    klingklangmatze
                  </a>{' '}
                  for providing great insights on how to create ablpreset files.
                </p>
                <p className='text-text-light'>
                  Drum icon by{' '}
                  <a
                    href='https://www.magnific.com/author/iconfromus/icons'
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-accent-yellow hover:underline font-medium'
                  >
                    iconfromus
                  </a>{' '}
                  from{' '}
                  <a
                    href='https://www.magnific.com/icon/drum_8584847'
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-accent-yellow hover:underline font-medium'
                  >
                    Magnific
                  </a>, used under its attribution licence. The same goes for the favicon, the
                  home-screen icon and the social preview image, which are made from it.
                </p>
                <p className='text-text-light'>
                  Check out{' '}
                  <a
                    href='https://www.kit-maker.com/'
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-accent-yellow hover:underline font-medium'
                  >
                    Kit Maker
                  </a>{' '}
                  and{' '}
                  <a
                    href='https://movestudio.reocities.xyz/'
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-accent-yellow hover:underline font-medium'
                  >
                    Move Studio
                  </a>{' '}
                  for other great tools for kit creation.
                </p>
              </section>
            </div>

            {/* Modal Footer */}
            <div className='px-6 sm:px-8 py-4 border-t border-border-dark bg-surface-modal-header flex justify-end shrink-0'>
              <button
                type='button'
                onClick={() => setIsHelpOpen(false)}
                className='px-6 py-2.5 bg-accent-yellow text-text-inverse font-bold uppercase text-sm tracking-wider rounded-lg hover:brightness-110 transition-all cursor-pointer'
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
