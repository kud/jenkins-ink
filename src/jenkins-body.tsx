import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react"
import { Box, Text, useInput, useWindowSize } from "ink"
import chalk from "chalk"
import wrapAnsi from "wrap-ansi"
import {
  jobPath,
  type JenkinsClient,
  type JenkinsArtifact,
  type JenkinsBuild,
  type JenkinsJob,
} from "@kud/jenkins"
import {
  appendToLog,
  emptyLogAppendState,
  findMatchingLines,
  firstLineOfLevel,
  lineRows,
  processLog,
  type LogAppendState,
  type LogLine,
} from "./lib/log-format.js"
import {
  clampPosition,
  lastPosition,
  movePosition,
  rowsFrom,
  type LogPosition,
  type LogRows,
} from "./lib/log-window.js"
import { Overlay, StatusBar } from "./components/chrome.js"
import { FilterBar, Panel, Spinner, useFilterMode } from "@kud/ink-ui"
import { openInBrowser, saveArtifact } from "./lib/host.js"
import {
  readForm,
  showText,
  triggerCommand,
  type TriggerForm,
} from "./lib/trigger-form.js"
import { BuildInfo } from "./components/build-info.js"
import { BuildList } from "./components/build-list.js"
import { JobList } from "./components/job-list.js"
import { LogView } from "./components/log-view.js"
import { StageTree } from "./components/stage-tree.js"

export interface JenkinsBodyProps {
  client: JenkinsClient
  jobSearchLimit: number
  buildsLimit: number
  preselectJob: string | null
  jobsFilter: string[] | null
  singleJobMode: boolean
  onExit: () => void
  /**
   * Fires as this body's own layers open and close, so the host's app keys
   * can stand down: `typing` while a text mode or a list filter's field is
   * live (`q` is a letter), `layer` while an overlay, a confirm or a kept list
   * filter is up (esc is the body's, not the host's back — a kept filter is
   * the bottom of the peel, cleared by `esc`).
   */
  onFocus?: (state: { layer: boolean; typing: boolean }) => void
}

type Focus = "jobs" | "builds" | "logs"
type Mode = null | "logSearch" | "jobLimit"
type OverlayKind =
  | null
  | "help"
  | "artifacts"
  | "actions"
  | "statusFilter"
  | "stages"
  | "trigger"
type StageLevel = "stages" | "steps" | "log"
type Request = "jobs" | "builds" | "log" | "detail" | "refresh"

interface ActionItem {
  key: "abort" | "trigger" | "web" | "artifacts" | "stages"
  label: string
  hint: string
}

// Statuses offered in the multi-select filter modal. Any build state outside
// this list (e.g. NOT_BUILT / UNKNOWN) is always shown.
const BUILD_STATUSES = [
  "SUCCESS",
  "FAILURE",
  "UNSTABLE",
  "ABORTED",
  "RUNNING",
] as const
const AUTO_REFRESH_MS = 10000
const NO_BUILDS: JenkinsBuild[] = []

// The index of the selected item, or the first one when it is not listed.
const indexOfSelected = <T,>(items: T[], selected: (item: T) => boolean) =>
  Math.max(0, items.findIndex(selected))

const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v))

// `name` is only the last segment ("main"), which a job in another folder or at
// the top level can share: every request and action needs the whole path.
const jobFullName = (job: JenkinsJob | undefined): string | null =>
  job?.fullName || job?.name || null

// A branch called "feature/login" is listed as "feature%2Flogin".
const sameJob = (a: string | null, b: string | null) =>
  a?.replace(/%2F/gi, "/") === b?.replace(/%2F/gi, "/")

// The job's path on the web. A build's own URL is the better source: in a typed
// "repo/feature/login", only Jenkins knows which slashes belong to the branch.
const webPath = (job: string, build: JenkinsBuild | null): string => {
  const { url } = (build ?? {}) as { url?: string }
  const at = url?.indexOf("/job/") ?? -1
  if (!url || at < 0) return jobPath(job)
  return url
    .slice(at + 1)
    .split("/")
    .filter(Boolean)
    .slice(0, -1) // the build number
    .join("/")
}

// A refresh may miss a build whose own request failed, or push the selected
// one past the limit: neither should make it vanish from under the cursor.
const mergeBuilds = (
  previous: JenkinsBuild[],
  next: JenkinsBuild[],
  limit: number,
  selected: number | null,
): JenkinsBuild[] => {
  const answered = new Set(next.map((b) => b.number))
  return [...next, ...previous.filter((b) => !answered.has(b.number))]
    .sort((a, b) => b.number - a.number)
    .filter((b, i) => i < limit || b.number === selected)
}

const buildState = (b: JenkinsBuild) =>
  b.building ? "RUNNING" : b.result || "UNKNOWN"

const useTermSize = () => {
  const { columns, rows } = useWindowSize()
  return { cols: columns || 80, rows: rows || 24 }
}

// ink-ui's FilterBar, held to one row: the panes are narrow, and a term long
// enough to wrap would push the list's last row out of the frame.
const ListFilterBar = (props: ComponentProps<typeof FilterBar>) =>
  props.term === null ? null : (
    <Box height={1} overflow="hidden">
      <FilterBar {...props} />
    </Box>
  )

// An overlay covers the status bar, so it carries the status line itself.
const OverlayStatus = ({ status, busy }: { status: string; busy: boolean }) => (
  <Box>
    {busy ? (
      <Box flexShrink={0} marginRight={1}>
        <Spinner />
      </Box>
    ) : null}
    <Text wrap="truncate">{status}</Text>
  </Box>
)

export const JenkinsBody = ({
  client,
  jobSearchLimit,
  buildsLimit,
  preselectJob,
  jobsFilter,
  singleJobMode,
  onExit,
  onFocus,
}: JenkinsBodyProps) => {
  const { cols, rows } = useTermSize()

  // ---- layout maths (fullscreen) ------------------------------------------
  const bodyHeight = Math.max(3, rows - 3) // minus status bar
  const jobsWidth = singleJobMode ? 0 : Math.max(16, Math.floor(cols * 0.2))
  const buildsWidth = singleJobMode
    ? Math.max(20, Math.floor(cols * 0.3))
    : Math.max(16, Math.floor(cols * 0.2))
  const metadataHeight = 4
  const rightWidth = Math.max(
    20,
    cols - (singleJobMode ? 0 : jobsWidth) - buildsWidth,
  )
  const logContentWidth = Math.max(10, rightWidth - 2) // inside the log panel border
  const logRows = Math.max(1, bodyHeight - metadataHeight - 3) // 2 border + 1 title
  const listRows = Math.max(1, bodyHeight - 3)

  // ---- data state ----------------------------------------------------------
  const [jobs, setJobs] = useState<JenkinsJob[]>(
    singleJobMode && jobsFilter
      ? [{ name: jobsFilter[0], fullName: jobsFilter[0] }]
      : [],
  )
  // Selections name the item, not its row, so a refresh cannot move them. Null
  // is the first row.
  const [jobKey, setJobKey] = useState<string | null>(null)
  const [foldersOnly, setFoldersOnly] = useState(false)

  // Kept with the job they were loaded for: while another job's builds are on
  // their way the list is empty instead of showing the previous job's.
  const [loaded, setLoaded] = useState<{
    job: string | null
    builds: JenkinsBuild[]
  }>({ job: null, builds: NO_BUILDS })
  const [buildNumber, setBuildNumber] = useState<number | null>(null)
  // Multi-select status filter (all shown by default); builds always newest-first.
  const [statuses, setStatuses] = useState<Set<string>>(
    () => new Set(BUILD_STATUSES),
  )
  const [statusSel, setStatusSel] = useState(0)
  // Log order: descending = newest line at the top (default).
  const [logDescending, setLogDescending] = useState(true)

  const [logLines, setLogLines] = useState<LogLine[]>([])
  // The line at the top of the pane, by its place in the log rather than on
  // screen. Null keeps to the latest line.
  const [logTop, setLogTop] = useState<LogPosition | null>(null)
  const [showLineNumbers, setShowLineNumbers] = useState(true)
  // Wrap is ON by default: it pre-segments log lines to the pane width before
  // Ink renders, which avoids Ink's runtime truncate (unreliable with wide/emoji
  // chars in some terminals — lines would overflow and the terminal hard-wraps,
  // corrupting the layout). Press `w` in the logs pane to switch to truncate.
  const [wrap, setWrap] = useState(true)
  const [bookmarks, setBookmarks] = useState<number[]>([]) // line indices
  const [logSearchApplied, setLogSearchApplied] = useState("")
  const [logMatches, setLogMatches] = useState<number[]>([])
  const [logMatchIdx, setLogMatchIdx] = useState(-1)

  const [follow, setFollow] = useState(false)
  // What `t` chose. Null until it is pressed: refresh while the selected build
  // runs.
  const [autoChoice, setAutoChoice] = useState<boolean | null>(null)
  const [logRetry, setLogRetry] = useState(0)
  const [focus, setFocus] = useState<Focus>(singleJobMode ? "builds" : "jobs")
  const [mode, setMode] = useState<Mode>(null)
  const [draft, setDraft] = useState("") // live text for the active mode
  const [overlay, setOverlay] = useState<OverlayKind>(null)
  const [artifacts, setArtifacts] = useState<JenkinsArtifact[]>([])
  const [artifactSel, setArtifactSel] = useState(0)
  const [actionSel, setActionSel] = useState(0)
  // Stage drill-down overlay: one overlay, three levels (stages → steps → log).
  const [pipelineStages, setPipelineStages] = useState<any>(null)
  const [stageSel, setStageSel] = useState(0)
  const [stageLevel, setStageLevel] = useState<StageLevel>("stages")
  const [stageSteps, setStageSteps] = useState<any[]>([])
  const [stepSel, setStepSel] = useState(0)
  const [stepLog, setStepLog] = useState("")
  const [stepLogScroll, setStepLogScroll] = useState(0)
  const [status, setStatus] = useState("Initializing…")
  const [pending, setPending] = useState<ReadonlySet<Request>>(
    () => new Set(singleJobMode ? [] : ["jobs"]), // asked for on mount
  )
  const mark = useCallback(
    (request: Request, inFlight: boolean) =>
      setPending((prev) => {
        if (prev.has(request) === inFlight) return prev
        const next = new Set(prev)
        if (inFlight) next.add(request)
        else next.delete(request)
        return next
      }),
    [],
  )
  // Names its job: the list can still change between the question and the `y`.
  const [confirm, setConfirm] = useState<{
    job: string
    n: number
  } | null>(null)
  // No `form` yet: its parameters are still on their way, so `y` does nothing.
  const [trigger, setTrigger] = useState<{
    job: string
    form?: TriggerForm
  } | null>(null)
  const [tick, setTick] = useState(0) // manual refresh trigger

  const jobLimitRef = useRef(jobSearchLimit)
  const abortRef = useRef<AbortController | null>(null)

  // The two list filters, vim's way (ink-ui's `useFilterMode`): `/` types into
  // the focused list's filter and it narrows live, `↵` or `esc` keeps it and hands
  // the letters back as hotkeys, `/` again edits it, `esc` then clears it. Only the
  // focused list's hook listens, so `/` on the logs pane stays the log search.
  const filterKeysFree = overlay === null && confirm === null && mode === null
  const resetJobSel = useCallback(() => setJobKey(null), [])
  const resetBuildSel = useCallback(() => setBuildNumber(null), [])
  const jobFilter = useFilterMode({
    isActive: filterKeysFree && focus === "jobs",
    onChange: resetJobSel,
  })
  const buildFilter = useFilterMode({
    isActive: filterKeysFree && focus === "builds",
    onChange: resetBuildSel,
  })
  const filterTyping = jobFilter.typing || buildFilter.typing

  useEffect(() => {
    onFocus?.({
      layer:
        overlay !== null ||
        confirm !== null ||
        jobFilter.active ||
        buildFilter.active,
      typing: mode !== null || filterTyping,
    })
  }, [
    overlay,
    confirm,
    mode,
    jobFilter.active,
    buildFilter.active,
    filterTyping,
    onFocus,
  ])

  // The host unmounts this body when it quits or goes back; the in-flight log
  // stream used to be aborted by the body's own `q`, which is no longer bound.
  useEffect(() => () => abortRef.current?.abort(), [])
  const rawRef = useRef("")
  const preselectDone = useRef(false)

  // ---- derived: filtered lists --------------------------------------------
  const filteredJobs = useMemo(() => {
    let list = jobs
    if (jobFilter.term) {
      const q = jobFilter.term.toLowerCase()
      list = list.filter((j) =>
        (j.fullName || j.name || "").toLowerCase().includes(q),
      )
    }
    if (foldersOnly)
      list = list.filter((j) => (j.fullName || j.name || "").includes("/"))
    return list
  }, [jobs, jobFilter.term, foldersOnly])

  const jobSel = indexOfSelected(filteredJobs, (j) => jobFullName(j) === jobKey)
  const currentJob =
    singleJobMode && jobsFilter
      ? jobsFilter[0]
      : jobFullName(filteredJobs[jobSel])
  const currentJobObj = singleJobMode ? null : (filteredJobs[jobSel] ?? null)
  const builds = loaded.job === currentJob ? loaded.builds : NO_BUILDS
  const awaitingBuilds = currentJob !== null && loaded.job !== currentJob
  // Nothing can be picked yet: builds and log follow from the first job.
  const loadingBuilds =
    awaitingBuilds || (currentJob === null && pending.has("jobs"))

  const filteredBuilds = useMemo(() => {
    // Always newest-first; filter by the selected status set (states outside the
    // known list are always shown so nothing silently disappears).
    const base = builds.slice().sort((a, b) => b.number - a.number)
    const byStatus = base.filter((b) => {
      const state = buildState(b)
      return (
        !BUILD_STATUSES.includes(state as (typeof BUILD_STATUSES)[number]) ||
        statuses.has(state)
      )
    })
    if (!buildFilter.term) return byStatus
    const q = buildFilter.term.toLowerCase()
    return byStatus.filter((b) =>
      `#${b.number} ${buildState(b)}`.toLowerCase().includes(q),
    )
  }, [builds, statuses, buildFilter.term])

  const buildSel = indexOfSelected(
    filteredBuilds,
    (b) => b.number === buildNumber,
  )
  const selectedBuild = filteredBuilds[buildSel] ?? null
  const selectedBuildNumber = selectedBuild?.number ?? null

  // Log display: a line takes one row (wrap off) or several (wrap on). Only the
  // lines on screen are rendered: highlighting and wrapping a whole 50k-line log
  // holds the event loop, and so every key, for seconds. Rows are cached by
  // LogLine identity, and dropped when a display toggle changes.
  const rowCacheRef = useRef<{ key: string; map: WeakMap<LogLine, string[]> }>({
    key: "",
    map: new WeakMap(),
  })
  const rowCacheKey = `${wrap}|${logContentWidth}|${showLineNumbers}|${logSearchApplied}|${bookmarks.join(",")}`
  if (rowCacheRef.current.key !== rowCacheKey)
    rowCacheRef.current = { key: rowCacheKey, map: new WeakMap() }

  // Descending = newest line at the top, each line's own rows in reading order.
  // The same sum maps a display index to a log index and back.
  const toLogLine = (line: number) =>
    logDescending ? logLines.length - 1 - line : line
  const logRowsModel: LogRows = {
    count: logLines.length,
    rowsAt: (index) => {
      const line = logLines[toLogLine(index)]
      const cached = rowCacheRef.current.map.get(line)
      if (cached) return cached
      const rows = lineRows(line, {
        width: logContentWidth,
        wrap,
        showLineNumbers,
        bookmarked: bookmarks.includes(line.number - 1),
        searchQuery: logSearchApplied || null,
      })
      rowCacheRef.current.map.set(line, rows)
      return rows
    },
  }
  const latestPosition = (): LogPosition =>
    logDescending ? { line: 0, row: 0 } : lastPosition(logRowsModel, logRows)
  const toDisplay = (top: LogPosition | null): LogPosition =>
    top === null
      ? latestPosition()
      : clampPosition(logRowsModel, logRows, {
          line: toLogLine(top.line),
          row: top.row,
        })
  const toLogTop = (position: LogPosition): LogPosition | null => {
    const latest = latestPosition()
    return position.line === latest.line && position.row === latest.row
      ? null
      : { line: toLogLine(position.line), row: position.row }
  }
  const logPosition = toDisplay(logTop)

  const selectionRef = useRef({ job: jobKey, build: buildNumber })
  selectionRef.current = {
    job: jobFullName(filteredJobs[jobSel]),
    build: selectedBuildNumber,
  }
  // Hold on to what is selected now, even when it only was as the first row.
  const pinJob = () => setJobKey((key) => key ?? selectionRef.current.job)
  const pinBuild = () => setBuildNumber((n) => n ?? selectionRef.current.build)

  const building = selectedBuild?.building === true
  const autoRefresh = autoChoice ?? building

  // ---- load jobs -----------------------------------------------------------
  const jobsLoadRef = useRef(0)
  const jobsShownRef = useRef(false)
  const loadJobs = useCallback(async () => {
    if (singleJobMode) return
    const id = ++jobsLoadRef.current
    const show = (list: JenkinsJob[]) => {
      if (jobsLoadRef.current === id) setJobs(list.slice())
    }
    mark("jobs", true)
    setStatus("Loading jobs…")
    try {
      if (jobsFilter && jobsFilter.length) {
        show(await client.getSpecificJobs(jobsFilter))
      } else {
        // The first load fills the list as it goes; a later one replaces it
        // whole, or the list would empty and the selection with it.
        let list: JenkinsJob[] = []
        await client.searchJobsIncremental("", {
          limit: jobLimitRef.current,
          onBatch: (batch) => {
            list = batch
            if (!jobsShownRef.current) show(batch)
          },
        })
        show(list)
      }
      if (jobsLoadRef.current !== id) return
      jobsShownRef.current = true
      pinJob()
      setStatus("Jobs loaded")
    } catch (e) {
      if (jobsLoadRef.current === id)
        setStatus(`Job load error: ${(e as Error).message}`)
    } finally {
      if (jobsLoadRef.current === id) mark("jobs", false)
    }
  }, [client, jobsFilter, singleJobMode, mark])

  useEffect(() => {
    void loadJobs()
  }, [loadJobs])

  // preselect a job once jobs are present
  useEffect(() => {
    if (
      preselectDone.current ||
      !preselectJob ||
      singleJobMode ||
      !filteredJobs.length
    )
      return
    const idx = filteredJobs.findIndex((j) =>
      sameJob(jobFullName(j), preselectJob),
    )
    if (idx >= 0) {
      setJobKey(jobFullName(filteredJobs[idx]))
      preselectDone.current = true
    }
  }, [filteredJobs, preselectJob, singleJobMode])

  // ---- load builds when the current job changes ---------------------------
  const buildsInFlightRef = useRef<Promise<unknown>>(Promise.resolve())
  const selectNewestRef = useRef(false)
  const fetchBuilds = (job: string) => {
    const request = client.listBuilds(job, buildsLimit)
    buildsInFlightRef.current = Promise.allSettled([
      buildsInFlightRef.current,
      request,
    ])
    return request
  }
  useEffect(() => {
    if (!currentJob) {
      mark("builds", false)
      return
    }
    if (currentJobObj?.error) {
      mark("builds", false)
      setLoaded({ job: currentJob, builds: NO_BUILDS })
      setLogLines([])
      setStatus(chalk.red(`Job error: ${currentJobObj.error}`))
      return
    }
    let cancelled = false
    mark("builds", true)
    setStatus(`Loading builds for ${currentJob}…`)
    fetchBuilds(currentJob)
      .then((bs) => {
        if (cancelled) return
        mark("builds", false)
        setLoaded({ job: currentJob, builds: bs })
        if (selectNewestRef.current || awaitingBuilds) setBuildNumber(null)
        else pinBuild()
        selectNewestRef.current = false
        setStatus(
          bs.length
            ? chalk.green(`Builds loaded (${bs.length})`)
            : chalk.yellow(`No builds for ${currentJob}`),
        )
      })
      .catch((e) => {
        if (!cancelled) {
          mark("builds", false)
          setLoaded({ job: currentJob, builds: NO_BUILDS })
          setStatus(chalk.red(`Build load error: ${e.message}`))
        }
      })
    return () => {
      cancelled = true
    }
  }, [client, currentJob, currentJobObj?.error, buildsLimit, tick, mark])

  // ---- load / follow logs when the selected build changes -----------------
  // A running build's log is followed, which only fetches what is new, unless
  // `t` turned refreshing off and `f` did not ask for it. A stream outlives the
  // moment its build ends (`liveLog`), so that it delivers the last lines.
  const logKey = `${currentJob}#${selectedBuildNumber}`
  const [liveLog, setLiveLog] = useState<string | null>(null)
  const streaming =
    (follow || autoChoice !== false) && (building || liveLog === logKey)
  const shownLogRef = useRef<string | null>(null)
  const loadedLogRef = useRef<string | null>(null)
  const logFailedRef = useRef(false)
  const refreshNowRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!currentJob || selectedBuildNumber == null) {
      mark("log", false)
      shownLogRef.current = null
      setLogLines([])
      return
    }
    const load = `${logKey}@${tick}`
    if (shownLogRef.current !== logKey) {
      shownLogRef.current = logKey
      rawRef.current = ""
      setLogLines([])
      setLogTop(null)
    } else if (!streaming && loadedLogRef.current === load) {
      mark("log", false)
      return
    }
    const ac = new AbortController()
    abortRef.current?.abort()
    abortRef.current = ac
    logFailedRef.current = false
    mark("log", true)
    let cancelled = false

    const runFollow = async () => {
      setStatus(chalk.cyan(`Following build #${selectedBuildNumber}…`))
      setLiveLog(logKey)
      let appendState: LogAppendState = emptyLogAppendState()
      let raw = ""
      let replace = true
      try {
        await client.streamConsole(
          currentJob,
          selectedBuildNumber,
          (chunk) => {
            mark("log", false)
            raw += chunk // kept for the final reconcile + log search
            rawRef.current = raw
            loadedLogRef.current = load
            // Process only the new chunk, append its complete lines — O(chunk),
            // not O(whole buffer), so following a long build stays linear.
            const { lines, state } = appendToLog(chunk, appendState)
            appendState = state
            if (!lines.length) return
            // The stream starts from the first line: its first chunk takes the
            // place of whatever this build's log already showed.
            const fresh = replace
            replace = false
            setLogLines((prev) => (fresh ? lines : [...prev, ...lines]))
          },
          2000,
          { signal: ac.signal },
        )
        if (!ac.signal.aborted) {
          mark("log", false)
          // Final reconcile: flush the pending partial line & normalise.
          setLogLines(processLog(raw))
          loadedLogRef.current = load
          setLiveLog(null)
          setStatus(chalk.green(`Build #${selectedBuildNumber} complete`))
          refreshNowRef.current?.()
        }
      } catch (e) {
        if (ac.signal.aborted) return
        mark("log", false)
        logFailedRef.current = true
        loadedLogRef.current = null
        setLiveLog(null)
        setStatus(chalk.red(`Follow error: ${(e as Error).message}`))
      }
    }

    ;(async () => {
      if (streaming) {
        await runFollow()
        return
      }
      setStatus(`Fetching logs #${selectedBuildNumber}…`)
      try {
        const text = await client.getConsoleText(
          currentJob,
          selectedBuildNumber,
        )
        if (cancelled) return
        if (!text || !text.trim()) {
          if (building) {
            setFollow(true) // re-runs this effect in follow mode
            return
          }
          mark("log", false)
          loadedLogRef.current = load
          setLogLines([])
          setStatus(chalk.gray("No console output"))
          return
        }
        mark("log", false)
        loadedLogRef.current = load
        rawRef.current = text
        const lines = processLog(text)
        setLogLines(lines)
        const errors = lines.filter(
          (l) => l.level === "ERROR" || l.level === "FATAL",
        ).length
        const warns = lines.filter(
          (l) => l.level === "WARN" || l.level === "WARNING",
        ).length
        setStatus(
          chalk.green(`Logs loaded — ${lines.length} lines`) +
            (errors ? chalk.red(` ${errors} err`) : "") +
            (warns ? chalk.yellow(` ${warns} warn`) : ""),
        )
      } catch (e) {
        if (!cancelled) {
          mark("log", false)
          logFailedRef.current = true
          setStatus(chalk.red(`Log error: ${(e as Error).message}`))
        }
      }
    })()

    return () => {
      cancelled = true
      ac.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, currentJob, selectedBuildNumber, streaming, tick, logRetry])

  // ---- auto-refresh --------------------------------------------------------
  // The next refresh is only scheduled once the last one has answered, so a slow
  // server is never asked twice at a time. The log is not asked for here: it is
  // either being followed or finished. Nothing on screen waits for this.
  useEffect(() => {
    if (!autoRefresh || !currentJob || awaitingBuilds) return
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    let running = false
    let failed = false
    const schedule = () => {
      timer = setTimeout(() => void refresh(), AUTO_REFRESH_MS)
    }
    const refresh = async () => {
      if (running) return
      running = true
      clearTimeout(timer)
      await buildsInFlightRef.current
      if (stopped) return
      mark("refresh", true)
      try {
        const list = await fetchBuilds(currentJob)
        if (stopped) return
        pinBuild()
        setLoaded((prev) => ({
          job: currentJob,
          builds: mergeBuilds(
            prev.job === currentJob ? prev.builds : NO_BUILDS,
            list,
            buildsLimit,
            selectionRef.current.build,
          ),
        }))
        if (failed) setStatus(chalk.green("Refreshed"))
        failed = false
        if (logFailedRef.current) setLogRetry((n) => n + 1)
      } catch (e) {
        if (stopped) return
        failed = true
        setStatus(chalk.red(`Refresh failed: ${(e as Error).message}`))
      }
      running = false
      mark("refresh", false)
      schedule()
    }
    refreshNowRef.current = () => void refresh()
    schedule()
    return () => {
      stopped = true
      refreshNowRef.current = null
      clearTimeout(timer)
      mark("refresh", false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, client, currentJob, awaitingBuilds, buildsLimit, tick])

  // ---- log navigation helpers ---------------------------------------------
  const scrollLog = (delta: number) =>
    setLogTop((top) =>
      toLogTop(movePosition(logRowsModel, logRows, toDisplay(top), delta)),
    )
  const topLine = toLogLine(logPosition.line)
  const jumpToLine = (line: number) => setLogTop({ line, row: 0 })

  const jumpToLevel = (level: string) => {
    const idx = firstLineOfLevel(logLines, level, (logTop?.line ?? topLine) + 1)
    if (idx < 0) {
      setStatus(chalk.yellow(`No ${level} lines`))
      return
    }
    jumpToLine(idx)
    setStatus(chalk.green(`Jumped to ${level} @ line ${idx + 1}`))
  }

  const toggleBookmark = () => {
    const line = topLine // bookmark the top visible line
    setBookmarks((bm) =>
      bm.includes(line)
        ? bm.filter((x) => x !== line)
        : [...bm, line].sort((a, b) => a - b),
    )
    setStatus(chalk.green(`Bookmark toggled @ line ${line + 1}`))
  }

  const nextBookmark = () => {
    if (!bookmarks.length) {
      setStatus(chalk.yellow("No bookmarks — press m to add one"))
      return
    }
    const next =
      bookmarks.find((b) => b > (logTop?.line ?? topLine)) ?? bookmarks[0]
    jumpToLine(next)
    setStatus(
      chalk.green(
        `Bookmark ${bookmarks.indexOf(next) + 1}/${bookmarks.length} @ line ${next + 1}`,
      ),
    )
  }

  const gotoMatch = (dir: 1 | -1) => {
    if (!logMatches.length) return
    const i = clamp(logMatchIdx + dir, 0, logMatches.length - 1)
    const wrapped =
      logMatchIdx + dir < 0
        ? logMatches.length - 1
        : logMatchIdx + dir >= logMatches.length
          ? 0
          : i
    setLogMatchIdx(wrapped)
    jumpToLine(logMatches[wrapped])
    setStatus(chalk.green(`Match ${wrapped + 1}/${logMatches.length}`))
  }

  const openWeb = () => {
    if (!currentJob) {
      setStatus("No job selected")
      return
    }
    const base = client.baseUrl.replace(/\/$/, "")
    const open = (url: string) =>
      openInBrowser(url, () =>
        setStatus(chalk.red("No browser could be opened")),
      )
    const page = `${base}/${webPath(currentJob, selectedBuild)}/`
    if (focus === "builds" && selectedBuild) {
      open(`${page}${selectedBuild.number}/`)
      setStatus(`Opening build #${selectedBuild.number}…`)
    } else {
      open(page)
      setStatus(`Opening ${currentJob}…`)
    }
  }

  // Where the user is now, for a late answer to compare with where they were
  // when they asked: one that no longer matches is dropped, not shown.
  const view = {
    build: `${currentJob}#${selectedBuildNumber}`,
    free: overlay === null && mode === null && confirm === null,
    stage: overlay === "stages" ? `${stageLevel}:${stageSel}` : null,
    step: overlay === "stages" ? `${stageLevel}:${stageSel}:${stepSel}` : null,
  }
  const triggerRef = useRef(trigger)
  triggerRef.current = trigger
  const viewRef = useRef(view)
  viewRef.current = view
  const detailRef = useRef(0)

  const fetchDetail = async <T,>(
    loading: string,
    failure: string,
    load: () => Promise<T>,
    stillWanted: () => boolean,
    show: (result: T) => void,
  ) => {
    const id = ++detailRef.current
    const { build } = viewRef.current
    const current = () =>
      detailRef.current === id &&
      viewRef.current.build === build &&
      stillWanted()
    mark("detail", true)
    setStatus(loading)
    try {
      const result = await load()
      if (current()) show(result)
    } catch (e) {
      if (current()) setStatus(chalk.red(`${failure}: ${(e as Error).message}`))
    } finally {
      if (detailRef.current === id) mark("detail", false)
    }
  }

  const openArtifacts = async () => {
    if (!currentJob || !selectedBuild) {
      setStatus("No build selected")
      return
    }
    const { number } = selectedBuild
    await fetchDetail(
      "Loading artifacts…",
      "Artifact error",
      () => client.getArtifacts(currentJob, number),
      () => viewRef.current.free,
      ({ artifacts: list }) => {
        setArtifacts(list)
        setArtifactSel(0)
        setOverlay("artifacts")
        setStatus("Artifacts loaded")
      },
    )
  }

  // Stage drill-down loaders. Fetch on demand (on Enter), not on selection, so
  // arrowing through stages/steps doesn't hammer the API — mirrors openArtifacts.
  const openStages = async () => {
    if (!currentJob || selectedBuildNumber == null) {
      setStatus("No build selected")
      return
    }
    await fetchDetail(
      "Loading stages…",
      "Stages error",
      () => client.getPipelineStages(currentJob, selectedBuildNumber),
      () => viewRef.current.free,
      (data) => {
        setPipelineStages(data)
        setStageSel(0)
        setStageLevel("stages")
        setOverlay("stages")
        setStatus("Stages loaded")
      },
    )
  }

  const openSteps = async (stage: any) => {
    if (!currentJob || selectedBuildNumber == null || !stage?.id) return
    const asked = viewRef.current.stage
    await fetchDetail(
      `Loading steps for ${stage.name}…`,
      "Steps error",
      () => client.getStageSteps(currentJob, selectedBuildNumber, stage.id),
      () => viewRef.current.stage === asked,
      (data) => {
        setStageSteps(data?.stageFlowNodes ?? [])
        setStepSel(0)
        setStageLevel("steps")
        setStatus("Steps loaded")
      },
    )
  }

  const openStepLog = async (step: any) => {
    if (!currentJob || selectedBuildNumber == null || !step?.id) return
    const asked = viewRef.current.step
    await fetchDetail(
      `Loading log for ${step.name}…`,
      "Step log error",
      () => client.getStepLog(currentJob, selectedBuildNumber, step.id),
      () => viewRef.current.step === asked,
      (text) => {
        setStepLog(text || "(no log for this step)")
        setStepLogScroll(0)
        setStageLevel("log")
        setStatus("Step log loaded")
      },
    )
  }

  const downloadArtifact = async () => {
    const art = artifacts[artifactSel]
    if (!art || !currentJob || !selectedBuild) return
    setStatus(`Downloading ${art.fileName}…`)
    try {
      const buf = await client.downloadArtifact(
        currentJob,
        selectedBuild.number,
        art.relativePath,
      )
      saveArtifact(process.cwd(), art.fileName, buf)
      setStatus(chalk.green(`Saved ${art.fileName}`))
    } catch (e) {
      setStatus(chalk.red(`Download error: ${(e as Error).message}`))
    }
  }

  const clearFilters = () => {
    buildFilter.clear()
    jobFilter.clear()
    setLogSearchApplied("")
    setLogMatches([])
    setLogMatchIdx(-1)
    setStatuses(new Set(BUILD_STATUSES))
    setFoldersOnly(false)
    setStatus("Filters cleared")
  }

  // ---- input dispatch ------------------------------------------------------
  const commitMode = () => {
    if (mode === "logSearch") {
      setLogSearchApplied(draft)
      const m = findMatchingLines(logLines, draft)
      setLogMatches(m)
      setLogMatchIdx(m.length ? 0 : -1)
      if (m.length) jumpToLine(m[0])
      setStatus(
        m.length
          ? chalk.green(`${m.length} matches — n/N to navigate`)
          : chalk.yellow("No matches"),
      )
    } else if (mode === "jobLimit") {
      const n = parseInt(draft, 10)
      if (Number.isFinite(n) && n >= 0) {
        jobLimitRef.current = n
        setStatus(`Job limit: ${n === 0 ? "UNLIMITED" : n}`)
        void loadJobs()
      } else setStatus("Invalid job limit")
    }
    setMode(null)
    setDraft("")
  }

  // Actions available from the Enter menu, contextual to the selected build.
  const actionItems: ActionItem[] = [
    ...(selectedBuild?.building
      ? [
          {
            key: "abort" as const,
            label: "Abort running build",
            hint: `stop #${selectedBuild.number}`,
          },
        ]
      : []),
    {
      key: "trigger",
      label: "Trigger new build",
      hint: `re-run ${currentJob ?? "job"}`,
    },
    {
      key: "web",
      label: "Open in browser",
      hint: selectedBuild ? `build #${selectedBuild.number}` : "job page",
    },
    ...(selectedBuild
      ? [
          {
            key: "stages" as const,
            label: "View pipeline stages",
            hint: `stages & step logs`,
          },
        ]
      : []),
    { key: "artifacts", label: "View artifacts", hint: "list & download" },
  ]

  const openActions = () => {
    if (!currentJob) {
      setStatus("No job selected")
      return
    }
    setActionSel(0)
    setOverlay("actions")
  }

  const askToStop = (build: JenkinsBuild) => {
    if (currentJob) setConfirm({ job: currentJob, n: build.number })
  }
  const askToTrigger = async () => {
    if (!currentJob) return setStatus("No job selected")
    const asked = { job: currentJob }
    setTrigger(asked)
    setOverlay("trigger")
    try {
      const form = readForm(await client.getJobParameters(asked.job))
      // Closed, or asked again, while this was on its way.
      setTrigger((now) => (now === asked ? { ...asked, form } : now))
    } catch (e) {
      if (triggerRef.current !== asked) return
      closeTrigger()
      setStatus(
        chalk.red(
          `Not triggered, its parameters are unknown: ${(e as Error).message}`,
        ),
      )
    }
  }
  const closeTrigger = () => {
    setTrigger(null)
    setOverlay(null)
  }

  // Every value in full, or `fits` is false and nothing is sent: half a value
  // is not something to say yes to.
  const triggerWidth = Math.min(cols - 4, 100) - 4
  const triggerRows = (trigger?.form?.values ?? []).flatMap(([name, value]) =>
    wrapAnsi(
      `${chalk.cyan(showText(name))} = ${showText(value)}`,
      Math.max(1, triggerWidth - 2),
      { hard: true, trim: false },
    )
      .split("\n")
      // Indented, so the rest of a long value cannot pass for another one.
      .map((row, i) => (i ? `  ${row}` : row)),
  )
  const triggerFits = triggerRows.length <= rows - 8
  const triggerReady =
    !!trigger?.form && trigger.form.refused.length === 0 && triggerFits

  const runAction = (item: ActionItem) => {
    setOverlay(null)
    if (item.key === "abort" && selectedBuild) askToStop(selectedBuild)
    else if (item.key === "trigger") void askToTrigger()
    else if (item.key === "web") openWeb()
    else if (item.key === "artifacts") void openArtifacts()
    else if (item.key === "stages") void openStages()
  }

  // Jenkins exposes a single "abort" — stop/kill/cancel all resolve to stopBuild.
  const stopConfirmed = async () => {
    const c = confirm
    setConfirm(null)
    if (!c) return
    setStatus(chalk.yellow(`Stopping #${c.n}…`))
    try {
      await client.stopBuild(c.job, c.n)
      setStatus(chalk.green(`Aborted #${c.n}`))
      setTick((t) => t + 1)
    } catch (e) {
      setStatus(chalk.red(`Stop failed: ${(e as Error).message}`))
    }
  }

  const triggerConfirmed = async (job: string, { values }: TriggerForm) => {
    closeTrigger()
    setStatus(chalk.yellow(`Triggering ${job}…`))
    try {
      if (values.length)
        await client.triggerBuildWithParameters(job, Object.fromEntries(values))
      else await client.triggerBuild(job)
      setStatus(chalk.green("Build queued"))
      // Give Jenkins a moment to register the build, then move to it.
      setTimeout(() => {
        // Unless they have gone to another job meanwhile.
        selectNewestRef.current = viewRef.current.build.startsWith(`${job}#`)
        setTick((t) => t + 1)
      }, 1500)
    } catch (e) {
      setStatus(chalk.red(`Trigger failed: ${(e as Error).message}`))
    }
  }

  const cancelMode = () => {
    setMode(null)
    setDraft("")
    setStatus("Cancelled")
  }

  const moveListSelection = (delta: number) => {
    if (focus === "jobs")
      setJobKey((key) => {
        const at = indexOfSelected(filteredJobs, (j) => jobFullName(j) === key)
        return jobFullName(
          filteredJobs[clamp(at + delta, 0, filteredJobs.length - 1)],
        )
      })
    else if (focus === "builds")
      setBuildNumber((n) => {
        const at = indexOfSelected(filteredBuilds, (b) => b.number === n)
        const to = clamp(at + delta, 0, filteredBuilds.length - 1)
        return filteredBuilds[to]?.number ?? null
      })
  }

  useInput((input, key) => {
    // ---- overlays ----
    if (overlay === "help") {
      if (input === "?" || key.escape) setOverlay(null)
      return
    }
    if (overlay === "artifacts") {
      if (key.escape || input === "a") setOverlay(null)
      else if (key.upArrow || input === "k")
        setArtifactSel((s) =>
          clamp(s - 1, 0, Math.max(0, artifacts.length - 1)),
        )
      else if (key.downArrow || input === "j")
        setArtifactSel((s) =>
          clamp(s + 1, 0, Math.max(0, artifacts.length - 1)),
        )
      else if (key.return) void downloadArtifact()
      return
    }
    if (overlay === "actions") {
      if (key.escape) setOverlay(null)
      else if (key.upArrow || input === "k")
        setActionSel((s) =>
          clamp(s - 1, 0, Math.max(0, actionItems.length - 1)),
        )
      else if (key.downArrow || input === "j")
        setActionSel((s) =>
          clamp(s + 1, 0, Math.max(0, actionItems.length - 1)),
        )
      else if (key.return && actionItems[actionSel])
        runAction(actionItems[actionSel])
      return
    }
    if (overlay === "statusFilter") {
      if (key.escape || key.return || input === "F") setOverlay(null)
      else if (key.upArrow || input === "k")
        setStatusSel((s) => clamp(s - 1, 0, BUILD_STATUSES.length - 1))
      else if (key.downArrow || input === "j")
        setStatusSel((s) => clamp(s + 1, 0, BUILD_STATUSES.length - 1))
      else if (input === " ") {
        const st = BUILD_STATUSES[statusSel]
        setStatuses((prev) => {
          const next = new Set(prev)
          next.has(st) ? next.delete(st) : next.add(st)
          return next
        })
      } else if (input === "a") setStatuses(new Set(BUILD_STATUSES))
      else if (input === "n") setStatuses(new Set())
      return
    }
    if (overlay === "stages") {
      const stages = pipelineStages?.stages ?? []
      if (stageLevel === "stages") {
        if (key.escape) setOverlay(null)
        else if (key.upArrow || input === "k")
          setStageSel((s) => clamp(s - 1, 0, Math.max(0, stages.length - 1)))
        else if (key.downArrow || input === "j")
          setStageSel((s) => clamp(s + 1, 0, Math.max(0, stages.length - 1)))
        else if (key.return && stages[stageSel])
          void openSteps(stages[stageSel])
      } else if (stageLevel === "steps") {
        if (key.escape) setStageLevel("stages")
        else if (key.upArrow || input === "k")
          setStepSel((s) => clamp(s - 1, 0, Math.max(0, stageSteps.length - 1)))
        else if (key.downArrow || input === "j")
          setStepSel((s) => clamp(s + 1, 0, Math.max(0, stageSteps.length - 1)))
        else if (key.return && stageSteps[stepSel])
          void openStepLog(stageSteps[stepSel])
      } else {
        // log level
        const maxScroll = Math.max(0, stepLog.split("\n").length - (rows - 6))
        if (key.escape) setStageLevel("steps")
        else if (key.upArrow || input === "k")
          setStepLogScroll((s) => clamp(s - 1, 0, maxScroll))
        else if (key.downArrow || input === "j")
          setStepLogScroll((s) => clamp(s + 1, 0, maxScroll))
        else if (key.pageUp)
          setStepLogScroll((s) => clamp(s - 10, 0, maxScroll))
        else if (key.pageDown)
          setStepLogScroll((s) => clamp(s + 10, 0, maxScroll))
      }
      return
    }

    if (overlay === "trigger") {
      if (input === "y" || input === "Y") {
        // Ignored, not refused, while the parameters load.
        if (trigger?.form && triggerReady)
          void triggerConfirmed(trigger.job, trigger.form)
      } else if (
        key.escape ||
        input === "n" ||
        input === "N" ||
        input === "q"
      ) {
        closeTrigger()
        setStatus("Not triggered")
      }
      return
    }

    // ---- confirmation gate ----
    if (confirm) {
      if (input === "y" || input === "Y") void stopConfirmed()
      else {
        setConfirm(null)
        setStatus("Cancelled")
      }
      return
    }

    // ---- text entry modes ----
    if (mode) {
      if (key.escape) cancelMode()
      else if (key.return) commitMode()
      else if (key.backspace || key.delete) setDraft((d) => d.slice(0, -1))
      else if (input && input.length === 1 && /[\w.:_\-/ ]/.test(input))
        setDraft((d) => d + input)
      return
    }

    // ---- list filter ----
    // While a filter's field is open its hook owns the letters, `↵` and `esc`;
    // only ↑↓ still walk the matches, so `j`/`k` type instead of moving.
    if (filterTyping) {
      if (key.upArrow) moveListSelection(-1)
      else if (key.downArrow) moveListSelection(1)
      return
    }
    // A kept filter is the bottom of the peel: `esc` clears the focused list's
    // first, then whichever other one is still standing.
    if (key.escape) {
      const focused =
        focus === "jobs" ? jobFilter : focus === "builds" ? buildFilter : null
      const kept = [focused, jobFilter, buildFilter].find((f) => f?.active)
      kept?.clear()
      return
    }

    // ---- build actions ----
    // Enter opens the contextual action menu (unless a pane needs Enter itself).
    if (key.return && focus !== "logs") {
      openActions()
      return
    }
    // Direct shortcuts (also available from the menu):
    if (input === "x") {
      if (selectedBuild?.building) askToStop(selectedBuild)
      else setStatus("Selected build is not running")
      return
    }
    if (input === "T") {
      askToTrigger()
      return
    }

    // ---- global keys ----
    // `q` is not bound here: quitting belongs to the host (ink-ui's
    // `useAppKeys`), which calls `onExit` from its own peel. Esc closes only
    // the layers this body pushes itself — overlays, confirms, text modes,
    // kept list filters.
    if (input === "r") {
      void loadJobs()
      setTick((t) => t + 1)
      setStatus("Refreshing…")
      return
    }
    if (input === "f") {
      setFollow((v) => !v)
      return
    }
    if (input === "S") {
      // Flip log order (newest-at-top ↔ oldest-at-top) and jump to the top.
      setLogDescending((v) => !v)
      setLogTop(logDescending ? { line: 0, row: 0 } : null)
      setStatus(
        `Log order: ${!logDescending ? "newest first" : "oldest first"}`,
      )
      return
    }
    if (input === "t") {
      setAutoChoice(!autoRefresh)
      setStatus(
        `Auto-refresh ${!autoRefresh ? `${AUTO_REFRESH_MS / 1000}s` : "OFF"}`,
      )
      return
    }
    if (input === "a") {
      void openArtifacts()
      return
    }
    if (input === "p") {
      void openStages()
      return
    }
    if (input === "L") {
      setMode("jobLimit")
      setDraft("")
      return
    }
    if (input === "F") {
      setStatusSel(0)
      setOverlay("statusFilter")
      return
    }
    if (input === "o" && !singleJobMode) {
      setFoldersOnly((v) => !v)
      return
    }
    if (input === "c") {
      clearFilters()
      return
    }
    if (input === "?") {
      setOverlay("help")
      return
    }
    // On the jobs and builds panes `/` belongs to that list's filter hook; on
    // the logs pane it is a find-in-log, a search rather than a filter.
    if (input === "/") {
      if (focus === "logs") {
        setMode("logSearch")
        setDraft("")
      }
      return
    }
    if (input === "w") {
      if (focus === "logs") {
        setWrap((v) => !v)
        setStatus(`Word wrap ${!wrap ? "ON" : "OFF"}`)
      } else {
        openWeb()
      }
      return
    }

    // ---- pane navigation ----
    const panes: Focus[] = singleJobMode
      ? ["builds", "logs"]
      : ["jobs", "builds", "logs"]
    if (key.leftArrow) {
      setFocus((f) => panes[clamp(panes.indexOf(f) - 1, 0, panes.length - 1)])
      return
    }
    if (key.rightArrow) {
      setFocus((f) => panes[clamp(panes.indexOf(f) + 1, 0, panes.length - 1)])
      return
    }
    if (input === "1" && !singleJobMode) return setFocus("jobs")
    if (input === "2") return setFocus("builds")
    if (input === "3") return setFocus("logs")

    // ---- focus-specific ----
    if (focus === "logs") {
      if (input === "g") return setLogTop(toLogTop({ line: 0, row: 0 }))
      if (input === "G")
        return setLogTop(toLogTop(lastPosition(logRowsModel, logRows)))
      if (input === "e") return jumpToLevel("ERROR")
      if (input === "W") return jumpToLevel("WARN")
      if (input === "i") return jumpToLevel("INFO")
      if (input === "l") return setShowLineNumbers((v) => !v)
      if (input === "m") return toggleBookmark()
      if (input === "M") return nextBookmark()
      if (input === "n") return gotoMatch(1)
      if (input === "N") return gotoMatch(-1)
      if (key.upArrow || input === "k") return scrollLog(-1)
      if (key.downArrow || input === "j") return scrollLog(1)
      if (key.pageUp) return scrollLog(-logRows)
      if (key.pageDown) return scrollLog(logRows)
      return
    }
    if (key.upArrow || input === "k") return moveListSelection(-1)
    if (key.downArrow || input === "j") return moveListSelection(1)
  })

  // ---- render helpers ------------------------------------------------------
  const visibleLog = rowsFrom(logRowsModel, logRows, logPosition)

  // Footer: context on the left, live state chips + hints right-aligned.
  const footer = (() => {
    if (confirm) {
      const q = `Abort running build #${confirm.n} of ${confirm.job}?`
      return { left: chalk.bold.red(q), right: chalk.gray("y / N") }
    }
    if (mode) {
      const labels: Record<Exclude<Mode, null>, string> = {
        logSearch: "Log search",
        jobLimit: "Job limit (0=∞)",
      }
      return {
        left: `${chalk.bold.magenta(labels[mode])}: ${draft}${chalk.inverse(" ")}`,
        right: chalk.gray("Enter apply · Esc cancel"),
      }
    }
    const badge = chalk.bold.bgGreen.black(` ${focus.toUpperCase()} `)
    const left = `${badge}  ${status}`
    // State chips: dim label + value, so they read as *state*, not keys.
    const chip = (label: string, on: boolean, onText = "on", offText = "off") =>
      `${chalk.gray(label)} ${on ? chalk.green(onText) : chalk.dim(offText)}`
    const allStatuses = statuses.size === BUILD_STATUSES.length
    const statusVal =
      statuses.size === 0
        ? chalk.red("none")
        : allStatuses
          ? chalk.dim("all")
          : chalk.cyan(`${statuses.size}/${BUILD_STATUSES.length}`)
    const chips = [
      chip("follow", follow),
      chip("wrap", wrap),
      `${chalk.gray("status")} ${statusVal}`,
      `${chalk.gray("logs")} ${chalk.dim(logDescending ? "newest↑" : "oldest↑")}`,
      autoRefresh ? chalk.green("auto") : "",
    ]
      .filter(Boolean)
      .join(chalk.dim("  "))
    // Key hints: highlighted KEY + label, so it's obvious `?` reveals all keys.
    const hint = (key: string, label: string) =>
      `${chalk.bold.cyan(key)} ${chalk.gray(label)}`
    // While a filter's field is open its keys are the only ones that work, so
    // they replace ours rather than sit beside them.
    const focusedFilter =
      focus === "jobs" ? jobFilter : focus === "builds" ? buildFilter : null
    const filterHints = (focusedFilter?.active ? focusedFilter.hints : []).map(
      ([key, label]) => hint(key, label),
    )
    const hints = (
      filterTyping
        ? filterHints
        : [
            ...filterHints,
            hint("↵", "menu"),
            hint("p", "stages"),
            hint("r", "refresh"),
            hint("?", "keys"),
            hint("q", "quit"),
          ]
    ).join(chalk.dim(" · "))
    const right = `${chips}    ${hints}`
    return { left, right }
  })()

  // ---- overlays ------------------------------------------------------------
  if (overlay === "help") {
    // key = bright cyan, label = default; grouped so hotkeys are easy to scan.
    const k = (key: string, label: string) =>
      `${chalk.bold.cyan(key)} ${chalk.gray(label)}`
    const row = (...pairs: Array<[string, string]>) =>
      pairs.map(([key, label]) => k(key, label)).join(chalk.gray("   "))
    return (
      <Overlay
        title="Keyboard shortcuts"
        color="cyan"
        width={cols}
        height={rows}
      >
        <Text bold color="magenta">
          Panes & navigation
        </Text>
        <Text>
          {row(
            ["←/→", "cycle panes"],
            ["1/2/3", "jump pane"],
            ["↑/↓", "move"],
            ["r", "refresh"],
            ["q", "quit"],
          )}
        </Text>
        <Text> </Text>
        <Text bold color="magenta">
          Build actions
        </Text>
        <Text>
          {row(
            ["↵", "action menu"],
            ["x", "abort build"],
            ["T", "trigger build"],
            ["a", "artifacts"],
            ["p", "pipeline stages"],
            ["w", "open in web"],
          )}
        </Text>
        <Text> </Text>
        <Text bold color="magenta">
          Filter & search
        </Text>
        <Text>
          {row(
            ["/", "filter list · find in log"],
            ["F", "status filter"],
            ["o", "folders"],
            ["c", "clear"],
            ["L", "job limit"],
          )}
        </Text>
        <Text> </Text>
        <Text bold color="magenta">
          Logs
        </Text>
        <Text>
          {row(
            ["f", "follow"],
            ["w", "wrap"],
            ["l", "line #s"],
            ["g/G", "top/bottom"],
            ["m/M", "bookmark"],
          )}
        </Text>
        <Text>
          {row(
            ["e/W/i", "jump err/warn/info"],
            ["n/N", "next/prev match"],
            ["S", "log order (newest/oldest)"],
            ["t", "auto-refresh"],
          )}
        </Text>
        <Text> </Text>
        <Text color="gray">
          {chalk.yellow("RUNNING")} {chalk.green("SUCCESS")}{" "}
          {chalk.red("FAILURE")} {chalk.magenta("UNSTABLE")}{" "}
          {chalk.cyan("ABORTED")}
          {chalk.gray("      ? or Esc to close")}
        </Text>
      </Overlay>
    )
  }
  if (overlay === "artifacts") {
    return (
      <Box width={cols} height={rows} flexDirection="column" padding={1}>
        <Text color="blue" bold>
          Artifacts — build #{selectedBuild?.number} ({artifacts.length})
        </Text>
        <Text> </Text>
        {artifacts.length === 0 ? (
          <Text color="gray">No artifacts</Text>
        ) : (
          artifacts.slice(0, rows - 5).map((a, i) => (
            <Text key={a.relativePath} wrap="truncate">
              {i === artifactSel
                ? `${chalk.cyan("❯")} ${a.relativePath}`
                : `  ${a.relativePath}`}
            </Text>
          ))
        )}
        <OverlayStatus status={status} busy={pending.has("detail")} />
        <Text color="gray">↑/↓ move · Enter download · a/Esc close</Text>
      </Box>
    )
  }
  if (overlay === "stages") {
    const stages = pipelineStages?.stages ?? []
    const stageName = stages[stageSel]?.name ?? ""
    const stepName = stageSteps[stepSel]?.name ?? ""
    const crumb =
      stageLevel === "stages"
        ? ""
        : stageLevel === "steps"
          ? ` · ${stageName}`
          : ` · ${stageName} › ${stepName}`
    const title = `Stages — ${currentJob ?? "job"} #${selectedBuild?.number ?? "?"}${crumb}`
    const innerRows = Math.max(1, rows - 6)
    const hint =
      stageLevel === "stages"
        ? "↑/↓ move · ↵ steps · q/Esc close"
        : stageLevel === "steps"
          ? "↑/↓ move · ↵ log · Esc back · q close"
          : "↑/↓ scroll · Esc back · q close"
    return (
      <Overlay title={title} color="green" width={cols} height={rows}>
        <StageTree
          level={stageLevel}
          stages={stages}
          steps={stageSteps}
          stepLog={stepLog
            .split("\n")
            .slice(stepLogScroll, stepLogScroll + innerRows)}
          selected={stageLevel === "steps" ? stepSel : stageSel}
          rows={innerRows}
        />
        <OverlayStatus status={status} busy={pending.has("detail")} />
        <Text color="gray">{hint}</Text>
      </Overlay>
    )
  }
  if (overlay === "actions") {
    const title = `Actions — ${currentJob ?? "job"}${
      selectedBuild
        ? ` #${selectedBuild.number} · ${buildState(selectedBuild)}`
        : ""
    }`
    return (
      <Overlay title={title} color="magenta" width={cols} height={rows}>
        {actionItems.map((it, i) => (
          <Text key={it.key} wrap="truncate">
            {i === actionSel
              ? `${chalk.cyan("❯")} ${it.label}`
              : `  ${it.label}`}
            {chalk.gray(`  — ${it.hint}`)}
          </Text>
        ))}
        <Text> </Text>
        <Text color="gray">↑/↓ move · ↵ run · Esc close</Text>
      </Overlay>
    )
  }
  if (overlay === "trigger" && trigger) {
    const { job, form } = trigger
    const refused = form?.refused ?? []
    if (form && !triggerReady) {
      // No border: the command is there to be selected with the mouse.
      return (
        <Box width={cols} height={rows} flexDirection="column" padding={1}>
          <Text color="yellow" bold wrap="truncate">
            Not triggered: {showText(job)}
          </Text>
          <Text> </Text>
          {triggerFits ? null : (
            <Text>
              Its values do not fit on this screen, so check them first.
            </Text>
          )}
          {refused
            .slice(0, Math.max(1, rows - 14))
            .map(({ name, reason }, i) => (
              <Text key={i} wrap="truncate">
                {chalk.cyan(showText(name))} {reason}
              </Text>
            ))}
          <Text> </Text>
          <Text>
            {refused.some(({ needsValue }) => needsValue)
              ? "Put your values in this command. Jenkins fills in the other defaults:"
              : "This command starts it with the defaults Jenkins holds:"}
          </Text>
          <Text> </Text>
          {triggerCommand(job, form).map((line, i) => (
            <Text key={i} color="green">
              {line}
            </Text>
          ))}
          <Text> </Text>
          <Text color="gray">Esc close</Text>
        </Box>
      )
    }
    return (
      <Overlay title="Trigger" color="red" width={cols} height={rows}>
        <Text bold>Trigger a new build of {showText(job)}?</Text>
        {triggerRows.length ? <Text> </Text> : null}
        {triggerRows.map((row, i) => (
          <Text key={i}>{row}</Text>
        ))}
        <Text> </Text>
        {form ? (
          <Text color="gray">
            {triggerRows.length ? "y start with these values" : "y start"} ·
            n/Esc cancel
          </Text>
        ) : (
          <OverlayStatus status="Reading its parameters…" busy />
        )}
      </Overlay>
    )
  }
  if (overlay === "statusFilter") {
    const paint = (s: string) =>
      s === "SUCCESS"
        ? chalk.green(s)
        : s === "FAILURE"
          ? chalk.red(s)
          : s === "UNSTABLE"
            ? chalk.magenta(s)
            : s === "ABORTED"
              ? chalk.cyan(s)
              : chalk.yellow(s)
    return (
      <Overlay
        title="Show build statuses"
        color="yellow"
        width={cols}
        height={rows}
      >
        {BUILD_STATUSES.map((s, i) => {
          const box = statuses.has(s) ? chalk.green("[x]") : chalk.gray("[ ]")
          const label = `${box} ${paint(s)}`
          return (
            <Text key={s} wrap="truncate">
              {i === statusSel ? `${chalk.cyan("❯")} ${label}` : `  ${label}`}
            </Text>
          )
        })}
        <Text> </Text>
        <Text color="gray">Space toggle · a all · n none · ↵/Esc close</Text>
      </Overlay>
    )
  }

  // ---- main layout ---------------------------------------------------------

  return (
    <Box width={cols} height={rows} flexDirection="column">
      <Box height={bodyHeight} flexDirection="row">
        {!singleJobMode && (
          <Panel
            title="Jobs"
            color="cyan"
            focused={focus === "jobs"}
            width={jobsWidth}
            height={bodyHeight}
          >
            <ListFilterBar
              term={jobFilter.term}
              typing={jobFilter.typing}
              matches={filteredJobs.length}
            />
            <JobList
              jobs={filteredJobs}
              selected={jobSel}
              rows={listRows - (jobFilter.active ? 1 : 0)}
              emptyText={pending.has("jobs") ? "Loading jobs…" : "No jobs"}
            />
          </Panel>
        )}
        <Panel
          title={`Builds (# State Dur Age)`}
          color="yellow"
          focused={focus === "builds"}
          width={buildsWidth}
          height={bodyHeight}
        >
          <ListFilterBar
            term={buildFilter.term}
            typing={buildFilter.typing}
            matches={filteredBuilds.length}
          />
          <BuildList
            builds={filteredBuilds}
            selected={buildSel}
            rows={listRows - (buildFilter.active ? 1 : 0)}
            emptyText={
              loadingBuilds
                ? "Loading builds…"
                : currentJob
                  ? "No builds"
                  : "Select a job"
            }
          />
        </Panel>
        <Box flexDirection="column" width={rightWidth} height={bodyHeight}>
          <Box
            height={metadataHeight}
            width={rightWidth}
            borderStyle="round"
            borderColor="cyan"
            flexDirection="column"
            overflow="hidden"
          >
            <Text color="cyan" bold wrap="truncate">
              Build Info
            </Text>
            {loadingBuilds ? (
              <Text color="gray">Loading…</Text>
            ) : (
              <BuildInfo build={selectedBuild} />
            )}
          </Box>
          <Panel
            title="Logs"
            color="magenta"
            focused={focus === "logs"}
            width={rightWidth}
            height={Math.max(3, bodyHeight - metadataHeight)}
          >
            {logLines.length === 0 ? (
              loadingBuilds || pending.has("log") ? (
                <Text color="gray">Loading logs…</Text>
              ) : (
                <Text color="gray">
                  {selectedBuild ? "No logs" : "No logs — select a build"}
                </Text>
              )
            ) : (
              <LogView lines={visibleLog} width={logContentWidth} />
            )}
          </Panel>
        </Box>
      </Box>
      <StatusBar
        left={footer.left}
        right={footer.right}
        width={cols}
        busy={pending.size > 0}
      />
    </Box>
  )
}
