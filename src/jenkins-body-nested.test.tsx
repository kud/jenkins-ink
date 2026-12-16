import { readFileSync, writeFileSync } from "node:fs"
import React from "react"
import { afterEach, describe, it, expect, vi } from "vitest"
import { cleanup, render } from "ink-testing-library"
import type { JenkinsBuild, JenkinsClient, JenkinsJob } from "@kud/jenkins"
import { JenkinsBody } from "./jenkins-body.js"

// See test-setup.ts: the opener is always a fake one that writes here.
const openedUrls = process.env.OPENED_URLS!
const opened = (url: string) =>
  vi.waitFor(
    () => expect(readFileSync(openedUrls, "utf8")).toBe(`${url}\n`),
    4000,
  )

const ESC = String.fromCharCode(27)
const DOWN = `${ESC}[B`
const RETURN = "\r"
const NESTED = "acme/api-gateway/main"
const BRANCH = "acme/api-gateway/feature%2Flogin"

// A top-level job shares its short name with the nested one.
const jobs: JenkinsJob[] = [
  { name: "main", fullName: "main", color: "blue" },
  { name: "main", fullName: NESTED, color: "blue" },
  { name: "feature%2Flogin", fullName: BRANCH, color: "blue" },
]

const mount = ({
  building = false,
  parameters = [],
  url,
  load,
  ...props
}: {
  building?: boolean
  parameters?: { name: string }[]
  url?: string
  load?: (onBatch: (list: JenkinsJob[]) => void) => Promise<void>
  preselectJob?: string
  jobsFilter?: string[]
  singleJobMode?: boolean
} = {}) => {
  const build = {
    number: 7,
    building,
    result: building ? null : "SUCCESS",
    url,
  } as unknown as JenkinsBuild
  const client = {
    baseUrl: "https://jenkins.example.test/",
    searchJobsIncremental: async (
      _query: string,
      { onBatch }: { onBatch: (list: JenkinsJob[]) => void },
    ) => (load ? load(onBatch) : onBatch(jobs)),
    getSpecificJobs: async () => jobs.slice(1),
    listBuilds: vi.fn(async () => [build]),
    getConsoleText: vi.fn(async () => "console text"),
    streamConsole: vi.fn(
      async (_job: string, _number: number, push: (text: string) => void) => {
        push("console text\n")
        await new Promise(() => {})
      },
    ),
    getArtifacts: vi.fn(async () => ({ artifacts: [] })),
    getPipelineStages: vi.fn(async () => ({
      stages: [{ id: "11", name: "Compile" }],
    })),
    getStageSteps: vi.fn(async () => ({
      stageFlowNodes: [{ id: "12", name: "Shell" }],
    })),
    getStepLog: vi.fn(async () => "step text"),
    stopBuild: vi.fn(async () => ({ stopped: true })),
    getJobParameters: vi.fn(async () => parameters),
    triggerBuild: vi.fn(async () => ({ queued: true })),
  }
  const view = render(
    <JenkinsBody
      client={client as unknown as JenkinsClient}
      jobSearchLimit={0}
      buildsLimit={5}
      preselectJob={null}
      jobsFilter={null}
      singleJobMode={false}
      onExit={() => {}}
      {...props}
    />,
  )
  const sees = (text: string) =>
    vi.waitFor(() => expect(view.lastFrame()).toContain(text), 4000)
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      view.stdin.write(key)
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
  }
  return { ...view, client, sees, press }
}

const called = (mock: unknown, ...args: unknown[]) =>
  vi.waitFor(() => expect(mock).toHaveBeenLastCalledWith(...args), 4000)

afterEach(() => {
  cleanup()
  writeFileSync(openedUrls, "")
})

describe("JenkinsBody with nested jobs", () => {
  it("reads builds, logs, stages and artefacts of the whole path", async () => {
    const { client, press, sees } = mount()
    await sees("console text")
    await press(DOWN)
    await called(client.listBuilds, NESTED, 5)
    await called(client.getConsoleText, NESTED, 7)
    await press("a")
    await called(client.getArtifacts, NESTED, 7)
    await sees("No artifacts")
    await press(ESC, "p")
    await called(client.getPipelineStages, NESTED, 7)
    await sees("Compile")
    await press(RETURN)
    await called(client.getStageSteps, NESTED, 7, "11")
    await sees("Shell")
    await press(RETURN)
    await called(client.getStepLog, NESTED, 7, "12")
  })

  it("triggers and stops the job it names, not its namesake", async () => {
    const { client, press, sees } = mount({ building: true })
    await sees("console text")
    await press(DOWN)
    await vi.waitFor(() =>
      expect(client.streamConsole.mock.lastCall?.slice(0, 2)).toEqual([
        NESTED,
        7,
      ]),
    )
    await press("T")
    await sees(`Trigger a new build of ${NESTED}?`)
    await press("y")
    await called(client.triggerBuild, NESTED)
    await press("x")
    await sees(`Abort running build #7 of ${NESTED}?`)
    await press("y")
    await called(client.stopBuild, NESTED, 7)
  })

  it("does not trigger a job that needs parameters", async () => {
    const { client, press, sees } = mount({
      preselectJob: NESTED,
      parameters: [{ name: "REGION" }],
    })
    await called(client.getConsoleText, NESTED, 7)
    await press("T", "y")
    await sees("Not triggered")
    expect(client.getJobParameters).toHaveBeenCalledWith(NESTED)
    expect(client.triggerBuild).not.toHaveBeenCalled()
  })

  it("keeps to the job in the question when the list changes under it", async () => {
    let replace = (_: JenkinsJob[]) => {}
    const { client, press, sees } = mount({
      load: async (onBatch) => {
        onBatch([jobs[1]])
        replace = onBatch
      },
    })
    await sees("console text")
    await press("T")
    replace([jobs[0], jobs[1]])
    await press("y")
    await called(client.triggerBuild, NESTED)
  })

  it("stays on the selected job while `r` reloads the list", async () => {
    let finish = () => {}
    let loads = 0
    const { client, press, sees } = mount({
      load: async (onBatch) => {
        onBatch([])
        if (loads++) await new Promise<void>((done) => (finish = done))
        onBatch(
          loads > 1 ? [{ name: "added", fullName: "added" }, ...jobs] : jobs,
        )
      },
    })
    await sees("console text")
    await press(DOWN)
    await called(client.listBuilds, NESTED, 5)
    await press("r", "T")
    await sees(`Trigger a new build of ${NESTED}?`)
    await press("n")
    finish()
    await sees("added")
    await press("T")
    await sees(`Trigger a new build of ${NESTED}?`)
  })

  it("uses the whole path for a list of chosen jobs", async () => {
    const { client } = mount({ jobsFilter: [NESTED, BRANCH] })
    await called(client.listBuilds, NESTED, 5)
  })

  it.each([
    [NESTED, NESTED],
    ["acme/api-gateway/feature/login", BRANCH],
  ])("preselects %s", async (preselectJob, job) => {
    const { client } = mount({ preselectJob })
    await called(client.getConsoleText, job, 7)
  })

  it("opens the nested job's own page", async () => {
    const { client, press, sees } = mount({ preselectJob: BRANCH })
    await called(client.getConsoleText, BRANCH, 7)
    await sees("console text")
    await press("2", "w")
    await opened(
      "https://jenkins.example.test/job/acme/job/api-gateway/job/feature%252Flogin/7/",
    )
  })

  it("takes a typed branch's page from its build, safe for a shell", async () => {
    const { press, sees } = mount({
      singleJobMode: true,
      jobsFilter: ["acme/api-gateway/feature/$(x)"],
      url: "https://ci.example.test/job/acme/job/api-gateway/job/feature%252F$(x)/7/",
    })
    await sees("console text")
    await press("w")
    await opened(
      "https://jenkins.example.test/job/acme/job/api-gateway/job/feature%252F$(x)/7/",
    )
  })
})
