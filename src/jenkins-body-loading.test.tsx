import React from "react"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { cleanup, render } from "ink-testing-library"
import type { JenkinsBuild, JenkinsClient } from "@kud/jenkins"
import { JenkinsBody } from "./jenkins-body.js"
import { lineRows } from "./lib/log-format.js"

vi.mock("./lib/log-format.js", async (original) => {
  const actual = await original<typeof import("./lib/log-format.js")>()
  return { ...actual, lineRows: vi.fn(actual.lineRows) }
})

const ESC = String.fromCharCode(27)
const DOWN = `${ESC}[B`
const RETURN = "\r"
const never = () => new Promise<never>(() => {})
const delay = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

const build = (number: number): JenkinsBuild =>
  ({
    number,
    building: false,
    result: "SUCCESS",
    duration: 1000,
  }) as JenkinsBuild

const mount = (overrides: Record<string, unknown>, singleJob = true) => {
  const client = {
    baseUrl: "https://jenkins.example.test",
    searchJobsIncremental: async (
      _query: string,
      { onBatch }: { onBatch: (list: unknown[]) => void },
    ) => onBatch([{ name: "api-gateway" }, { name: "web" }]),
    listBuilds: async () => [build(2), build(1)],
    getConsoleText: async () => "first line\nsecond line",
    ...overrides,
  } as unknown as JenkinsClient
  const view = render(
    <JenkinsBody
      client={client}
      jobSearchLimit={0}
      buildsLimit={10}
      preselectJob={null}
      jobsFilter={singleJob ? ["api-gateway"] : null}
      singleJobMode={singleJob}
      onExit={() => {}}
    />,
  )
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      view.stdin.write(key)
      await delay()
    }
  }
  const sees = (text: string) =>
    vi.waitFor(() => expect(view.lastFrame()).toContain(text), 4000)
  return { ...view, press, sees }
}

beforeEach(() => {
  vi.mocked(lineRows).mockClear()
})
afterEach(() => cleanup())

describe("JenkinsBody with a large log", () => {
  it("renders only the lines around the window", async () => {
    const text = Array.from({ length: 50_000 }, (_, i) => `line ${i + 1}`)
    const { lastFrame, press, sees } = mount({
      getConsoleText: async () => text.join("\n"),
    })
    await delay(200)
    await sees("line 50000")
    await press("3", "g", "G")
    expect(lastFrame()).toMatch(/ 1 +line 1\b/)
    expect(vi.mocked(lineRows).mock.calls.length).toBeLessThan(500)
  })
})

describe("JenkinsBody while a request is pending", () => {
  it("asks to pick a job only once the jobs are there", async () => {
    const search = deferred<void>()
    const { frames, sees } = mount(
      { searchJobsIncremental: () => search.promise },
      false,
    )
    await sees("Loading jobs…")
    await sees("Loading builds…")
    await sees("Loading logs…")
    expect(frames.join()).not.toMatch(/Select a|select a/)
    search.resolve()
    await sees("No jobs")
    await sees("Select a job")
  })

  it("says the log is loading, and another build can be picked", async () => {
    const { lastFrame, press, sees } = mount({
      getConsoleText: (_job: string, number: number) =>
        number === 2 ? never() : Promise.resolve("log of the first build"),
    })
    await delay()
    await sees("Loading logs…")
    await press(DOWN)
    await sees("log of the first build")
    expect(lastFrame()).not.toContain("Loading logs…")
  })

  it("does not show one job's builds under another", async () => {
    const getConsoleText = vi.fn(async () => "text")
    const { lastFrame, press, sees } = mount(
      {
        listBuilds: (job: string) =>
          job === "web" ? never() : Promise.resolve([build(2)]),
        getConsoleText,
      },
      false,
    )
    await delay()
    await sees("#2")
    await press(DOWN)
    await sees("Loading builds…")
    expect(lastFrame()).not.toContain("#2")
    expect(getConsoleText).not.toHaveBeenCalledWith("web", 2)
  })

  it("drops a stages answer that arrives after moving on", async () => {
    const stages = deferred<unknown>()
    const { lastFrame, press, sees } = mount({
      getPipelineStages: () => stages.promise,
    })
    await sees("first line")
    await press("p")
    await sees("Loading s") // cut short at 100 columns
    await press(DOWN)
    stages.resolve({ stages: [{ id: "1", name: "Compile" }] })
    await delay()
    expect(lastFrame()).not.toContain("Compile")
  })

  it("shows loading and failure inside the stages overlay", async () => {
    let fail = (_: Error) => {}
    const { lastFrame, press, sees } = mount({
      getPipelineStages: async () => ({
        stages: [{ id: "1", name: "Compile" }],
      }),
      getStageSteps: () => new Promise((_, reject) => (fail = reject)),
    })
    await sees("first line")
    await press("p", RETURN)
    await sees("Loading steps for Compile…")
    fail(new Error("HTTP 500"))
    await delay()
    await sees("Steps error: HTTP 500")
    await press(ESC)
    await sees("Builds")
  })
})
