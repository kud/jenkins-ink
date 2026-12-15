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
  return { ...view, press }
}

beforeEach(() => {
  vi.mocked(lineRows).mockClear()
})
afterEach(() => cleanup())

describe("JenkinsBody with a large log", () => {
  it("renders only the lines around the window", async () => {
    const text = Array.from({ length: 50_000 }, (_, i) => `line ${i + 1}`)
    const { lastFrame, press } = mount({
      getConsoleText: async () => text.join("\n"),
    })
    await delay(200)
    expect(lastFrame()).toContain("line 50000")
    await press("3", "g", "G")
    expect(lastFrame()).toMatch(/ 1 +line 1\b/)
    expect(vi.mocked(lineRows).mock.calls.length).toBeLessThan(500)
  })
})

describe("JenkinsBody while a request is pending", () => {
  it("says the log is loading, and another build can be picked", async () => {
    const { lastFrame, press } = mount({
      getConsoleText: (_job: string, number: number) =>
        number === 2 ? never() : Promise.resolve("log of the first build"),
    })
    await delay()
    expect(lastFrame()).toContain("Loading logs…")
    await press(DOWN)
    expect(lastFrame()).toContain("log of the first build")
    expect(lastFrame()).not.toContain("Loading logs…")
  })

  it("does not show one job's builds under another", async () => {
    const getConsoleText = vi.fn(async () => "text")
    const { lastFrame, press } = mount(
      {
        listBuilds: (job: string) =>
          job === "web" ? never() : Promise.resolve([build(2)]),
        getConsoleText,
      },
      false,
    )
    await delay()
    expect(lastFrame()).toContain("#2")
    await press(DOWN)
    expect(lastFrame()).toContain("Loading builds…")
    expect(lastFrame()).not.toContain("#2")
    expect(getConsoleText).not.toHaveBeenCalledWith("web", 2)
  })

  it("drops a stages answer that arrives after moving on", async () => {
    const stages = deferred<unknown>()
    const { lastFrame, press } = mount({
      getPipelineStages: () => stages.promise,
    })
    await delay()
    await press("p")
    expect(lastFrame()).toContain("Loading s") // cut short at 100 columns
    await press(DOWN)
    stages.resolve({ stages: [{ id: "1", name: "Compile" }] })
    await delay()
    expect(lastFrame()).not.toContain("Compile")
  })

  it("shows loading and failure inside the stages overlay", async () => {
    let fail = (_: Error) => {}
    const { lastFrame, press } = mount({
      getPipelineStages: async () => ({
        stages: [{ id: "1", name: "Compile" }],
      }),
      getStageSteps: () => new Promise((_, reject) => (fail = reject)),
    })
    await delay()
    await press("p", RETURN)
    expect(lastFrame()).toContain("Loading steps for Compile…")
    fail(new Error("HTTP 500"))
    await delay()
    expect(lastFrame()).toContain("Steps error: HTTP 500")
    await press(ESC)
    expect(lastFrame()).toContain("Builds")
  })
})
