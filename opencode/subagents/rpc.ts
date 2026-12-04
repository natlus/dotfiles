import { Rpc } from "@opencode/plugin/rpc"

export type ModelRef = { providerID: string; id: string; variant?: string }

export type AgentFile = {
  path: string
  // `model` as currently written in the file (null: none, so it inherits).
  model: ModelRef | null
}

export type State = {
  // Markdown file that defines each agent, for agents the dialog can edit.
  files: Record<string, AgentFile>
}

const modelRef = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
  additionalProperties: false,
}

const failed = {
  type: "object",
  properties: { reason: { type: "string" } },
  required: ["reason"],
}

export const SubagentsRpc = Rpc.define({
  id: "subagents",
  methods: {
    state: {
      input: { type: "object" },
      output: {
        type: "object",
        properties: { files: { type: "object" } },
        required: ["files"],
      },
    },
    set: {
      input: {
        type: "object",
        properties: {
          agentID: { type: "string" },
          // null removes `model`, so the agent inherits the parent session's model.
          model: { anyOf: [modelRef, { type: "null" }] },
        },
        required: ["agentID", "model"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { file: { type: "string" } },
        required: ["file"],
      },
      errors: { failed },
    },
  },
  events: {},
})
