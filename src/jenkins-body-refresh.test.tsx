import React from "react"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { cleanup, render } from "ink-testing-library"
import type { JenkinsBuild, JenkinsClient } from "@kud/jenkins"
import { JenkinsBody } from "./jenkins-body.js"

// Ten seconds of fake time would draw every frame of a real one.
vi.mock("@kud/ink-ui", async (original) => ({
  ...(await original<typeof import("@kud/ink-ui")>()),
  Spinner: () => null,
}))

const ESC = String.fromCharCode(27)
const DOWN = `${ESC}[B`
const PERIOD = 10_000

const build = (number: number, building = false): JenkinsBuild =>
  ({
    number,
    building,
    result: building ? null : "SUCCESS",
    duration: 1000,
  }) as JenkinsBuild

type Stream = {
  push: (text: string) => void
  end: () => void
  fail: (error: Error) => void
  signal: AbortSignal
}

// React schedules effects on the real event loop, so fake time moves in steps
// and lets them run in between.
const settle = async (ms = 100) => {
  for (let left = ms; left > 0; left -= 500) {
    await vi.advanceTimersByTimeAsync(Math.min(500, left))
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
  }
}

const mount = (initial: JenkinsBuild[], overrides = {}) => {
  const server = { builds: initial }
  const streams: Stream[] = []
  const client = {
    baseUrl: "https://jenkins.example.test",
    listBuilds: vi.fn(async () => server.builds),
    getConsoleText: vi.fn(async (_job: string, n: number) => `log of ${n}`),
    streamConsole: vi.fn(
      (
        _job: string,
        _number: number,
        push: (text: string) => void,
        _interval: number,
        { signal }: { signal: AbortSignal },
      ) =>
        new Promise<void>((end, fail) =>
          streams.push({ push, end, fail, signal }),
        ),
    ),
    ...overrides,
  }
  const view = render(
    <JenkinsBody
      client={client as unknown as JenkinsClient}
      jobSearchLimit={0}
      buildsLimit={3}
      preselectJob={null}
      jobsFilter={["api-gateway"]}
      singleJobMode
      onExit={() => {}}
    />,
  )
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      view.stdin.write(key)
      await settle()
    }
  }
  const selected = () =>
    view
      .lastFrame()
      ?.split("\n")
      .find((line) => line.includes("❯"))
      ?.match(/#\d+/)?.[0]
  return { ...view, client, server, streams, settle, press, selected }
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("JenkinsBody auto-refresh", () => {
  it("refreshes while the selected build runs and stops when it ends", async () => {
    const body = mount([build(5, true), build(4)])
    await body.settle()
    body.streams[0].push("compiling\n")
    await body.settle()
    expect(body.lastFrame()).toContain("compiling")
    await body.settle(PERIOD)
    expect(body.client.listBuilds).toHaveBeenCalledTimes(2)

    body.server.builds = [build(5), build(4)]
    body.streams[0].push("done\n")
    body.streams[0].end()
    await body.settle()
    expect(body.lastFrame()).not.toContain("RUNNING")
    expect(body.lastFrame()).toContain("done")
    const calls = body.client.listBuilds.mock.calls.length
    await body.settle(PERIOD * 5)
    expect(body.client.listBuilds).toHaveBeenCalledTimes(calls)
    expect(body.client.getConsoleText).not.toHaveBeenCalled()
    expect(body.client.streamConsole).toHaveBeenCalledTimes(1)
  })

  it("leaves a finished build alone", async () => {
    const body = mount([build(5), build(4)])
    await body.settle(PERIOD * 5)
    expect(body.client.listBuilds).toHaveBeenCalledTimes(1)
    expect(body.client.getConsoleText).toHaveBeenCalledTimes(1)
  })

  it("stays off for a running build once `t` turned it off", async () => {
    const body = mount([build(5, true), build(4, true)])
    await body.settle()
    await body.press("t")
    expect(body.streams[0].signal.aborted).toBe(true)
    await body.press(DOWN)
    await body.settle(PERIOD * 3)
    expect(body.client.listBuilds).toHaveBeenCalledTimes(1)
    expect(body.client.streamConsole).toHaveBeenCalledTimes(1)
  })

  it("stays on for a finished build once `t` turned it on", async () => {
    const body = mount([build(5), build(4)])
    await body.settle()
    await body.press("t")
    await body.settle(PERIOD * 2)
    expect(body.client.listBuilds).toHaveBeenCalledTimes(3)
    expect(body.client.getConsoleText).toHaveBeenCalledTimes(1)
  })

  it("never asks again while an answer is outstanding, and keys still work", async () => {
    let answer = (_: JenkinsBuild[]) => {}
    const listBuilds = vi
      .fn()
      .mockResolvedValueOnce([build(5, true)])
      .mockImplementation(() => new Promise((done) => (answer = done)))
    const body = mount([], { listBuilds })
    await body.settle(PERIOD * 6)
    expect(listBuilds).toHaveBeenCalledTimes(2)
    await body.press("?")
    expect(body.lastFrame()).toContain("Keyboard shortcuts")
    answer([build(5, true)])
    await body.settle(PERIOD + 200)
    expect(listBuilds).toHaveBeenCalledTimes(3)
  })

  it("keeps the selected build when newer ones arrive or its request fails", async () => {
    const body = mount([build(5), build(4, true), build(3)])
    await body.settle()
    await body.press(DOWN)
    expect(body.selected()).toBe("#4")
    body.server.builds = [build(9), build(8), build(7)]
    await body.settle(PERIOD)
    expect(body.lastFrame()).toContain("#9")
    expect(body.selected()).toBe("#4")
    expect(body.streams.at(-1)?.signal.aborted).toBe(false)
  })

  it("keeps the scroll position as lines arrive, unless on the latest", async () => {
    const body = mount([build(5, true)])
    await body.settle()
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `row-${from + i}\n`).join("")
    const top = () => body.lastFrame()?.match(/row-\d+/)?.[0]
    body.streams[0].push(lines(100, 200))
    await body.settle()
    body.streams[0].push(lines(200, 210))
    await body.settle()
    expect(top()).toBe("row-209")
    await body.press("3", DOWN, DOWN)
    expect(top()).toBe("row-207")
    body.streams[0].push(lines(210, 250))
    await body.settle()
    expect(top()).toBe("row-207")
    await body.press("g")
    expect(top()).toBe("row-249")
  })

  it("picks a broken stream up again without blanking the log", async () => {
    const body = mount([build(5, true)])
    await body.settle()
    body.streams[0].push("one\n")
    body.streams[0].fail(new Error("HTTP 502"))
    await body.settle()
    expect(body.lastFrame()).toContain("one")
    await body.settle(PERIOD)
    expect(body.streams).toHaveLength(2)
    expect(body.lastFrame()).toContain("one")
    body.streams[1].push("one\ntwo\n")
    await body.settle()
    expect(body.lastFrame()).toContain("two")
    expect(body.lastFrame()?.match(/\bone\b/g)).toHaveLength(1)
  })
})

describe("JenkinsBody on `r`", () => {
  it("keeps the selected job while the job list reloads", async () => {
    let finish = () => {}
    const jobs = [{ name: "api-gateway" }, { name: "web" }]
    let loads = 0
    const client = {
      baseUrl: "https://jenkins.example.test",
      searchJobsIncremental: async (
        _query: string,
        { onBatch }: { onBatch: (list: unknown[]) => void },
      ) => {
        onBatch([])
        if (loads++) await new Promise<void>((done) => (finish = done))
        onBatch(loads > 1 ? [{ name: "new" }, ...jobs] : jobs)
      },
      listBuilds: async (job: string) => [build(job === "web" ? 8 : 5)],
      getConsoleText: async () => "text",
    }
    const { lastFrame, stdin } = render(
      <JenkinsBody
        client={client as unknown as JenkinsClient}
        jobSearchLimit={0}
        buildsLimit={3}
        preselectJob={null}
        jobsFilter={null}
        singleJobMode={false}
        onExit={() => {}}
      />,
    )
    await settle()
    for (const key of [DOWN, "r"]) {
      stdin.write(key)
      await settle()
    }
    expect(lastFrame()).toMatch(/❯ .*web/)
    finish()
    await settle()
    expect(lastFrame()).toContain("new")
    expect(lastFrame()).toMatch(/❯ .*web/)
    expect(lastFrame()).toContain("#8")
  })
})
