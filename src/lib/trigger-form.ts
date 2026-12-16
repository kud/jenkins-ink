import type { JenkinsParameterDefinition } from "@kud/jenkins"

// Anything else (password, file, credentials, a plugin's own type) either hides
// its value or means more than the text we would show.
const SHOWABLE = /^(String|Text|Boolean|Choice)ParameterDefinition$/

const INVISIBLE =
  /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]|\p{Default_Ignorable_Code_Point}/gu

/** Text as it is, or quoted and escaped when the eye could misread it. */
export const showText = (text: string): string => {
  const misleading =
    text === "" || text !== text.trim() || /["\\]| {2}/.test(text)
  if (!misleading && text.search(INVISIBLE) < 0) return text
  return JSON.stringify(text).replace(
    INVISIBLE,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  )
}

export interface TriggerForm {
  /** Exactly what is shown, and exactly what is sent. */
  values: [name: string, value: string][]
  /** Why each remaining parameter rules out a trigger from here. */
  refused: { name: string; reason: string; needsValue: boolean }[]
}

export const readForm = (
  parameters: JenkinsParameterDefinition[],
): TriggerForm => {
  const form: TriggerForm = { values: [], refused: [] }
  const seen = new Set<string>()
  for (const { name, type = "", defaultValue } of parameters) {
    const hasDefault = ["string", "number", "boolean"].includes(
      typeof defaultValue,
    )
    const refuse = (reason: string, needsValue = false) =>
      form.refused.push({ name, reason, needsValue })
    if (seen.has(name)) refuse("declared twice")
    else if (/password/i.test(type)) refuse("a password")
    else if (/file/i.test(type))
      refuse("a file, only Jenkins' page can send it")
    else if (!SHOWABLE.test(type))
      refuse(
        `a type not shown here (${showText(type.replace(/ParameterDefinition$/, ""))})`,
        !hasDefault,
      )
    else if (!hasDefault) refuse("no default value", true)
    else form.values.push([name, String(defaultValue)])
    seen.add(name)
  }
  return form
}

const quote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`

/** The CLI command to run instead. Never carries a value, only VALUE. */
export const triggerCommand = (job: string, form: TriggerForm): string[] => {
  const missing = form.refused.filter(({ needsValue }) => needsValue)
  const parts = [
    `jenkins trigger ${quote(job)} --defaults`,
    ...missing.map(({ name }) => `  --param ${quote(`${name}=VALUE`)}`),
  ]
  return parts.map((part, i) => (i < parts.length - 1 ? `${part} \\` : part))
}
