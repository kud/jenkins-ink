import { describe, expect, it } from "vitest"
import { readForm, showText, triggerCommand } from "./trigger-form.js"

describe("showText", () => {
  it.each([
    ["main", "main"],
    ["déjà vu: 50%", "déjà vu: 50%"],
    ["", '""'],
    [" main", '" main"'],
    ["a  b", '"a  b"'],
    ["a\nb", '"a\\nb"'],
    ["C:\\tmp", '"C:\\\\tmp"'],
    ["\u001b[31mred", '"\\u001b[31mred"'],
    ["ab\u202Ecd", '"ab\\u{202e}cd"'],
    ["ab\u200Bcd", '"ab\\u{200b}cd"'],
    ["a\u00A0b", '"a\\u{a0}b"'],
  ])("shows %j as %s", (text, shown) => expect(showText(text)).toBe(shown))
})

describe("readForm", () => {
  const refusal = (type: string | undefined, defaultValue?: unknown) =>
    readForm([{ name: "P", type, defaultValue }]).refused[0]?.reason

  it("refuses what it cannot show faithfully", () => {
    expect(refusal("PasswordParameterDefinition", "x")).toBe("a password")
    expect(refusal("com.example.NonStoredPasswordParam")).toBe("a password")
    expect(refusal("FileParameterDefinition")).toContain("a file")
    expect(refusal("CredentialsParameterDefinition", "id")).toContain("type")
    expect(refusal(undefined, "x")).toContain("type")
    expect(refusal("StringParameterDefinition", null)).toContain("no default")
    expect(refusal("StringParameterDefinition", ["a"])).toContain("no default")
    expect(refusal("StringParameterDefinition", "")).toBeUndefined()
  })

  it("refuses a name declared twice", () => {
    const one = { name: "P", type: "StringParameterDefinition" }
    const form = readForm([
      { ...one, defaultValue: "a" },
      { ...one, defaultValue: "b" },
    ])
    expect(form.refused).toHaveLength(1)
  })
})

describe("triggerCommand", () => {
  it("quotes names for the shell", () => {
    const form = readForm([
      { name: "IT'S; $(x)", type: "StringParameterDefinition" },
    ])
    expect(triggerCommand("acme/o'neil", form)).toEqual([
      "jenkins trigger 'acme/o'\\''neil' --defaults \\",
      "  --param 'IT'\\''S; $(x)=VALUE'",
    ])
  })
})
