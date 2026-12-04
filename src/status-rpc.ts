import { Rpc } from '@opencode/plugin/rpc'

// Shared, implementation-free contract. No filesystem or Goal lifecycle
// code is loaded by a remote client importing this module.
export const GoalStatusRpc = Rpc.define({
  id: 'opencode-goal-status',
  methods: {
    dashboard: {
      "input": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "sessionID": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256
          }
        },
        "required": [
          "sessionID"
        ]
      },
      "output": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "schemaVersion": {
            "type": "integer",
            "const": 2
          },
          "sessionID": {
            "type": "string",
            "maxLength": 256
          },
          "directory": {
            "type": "string"
          },
          "text": {
            "type": "string",
            "maxLength": 4096
          },
          "ready": {
            "type": "boolean"
          },
          "token": {
            "type": "string",
            "maxLength": 64
          },
          "metrics": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "label": {
                  "type": "string",
                  "maxLength": 60
                },
                "value": {
                  "type": "string",
                  "maxLength": 120
                }
              },
              "required": [
                "label",
                "value"
              ]
            },
            "maxItems": 10
          },
          "items": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "id": {
                  "type": "string",
                  "maxLength": 256
                },
                "kind": {
                  "type": "string",
                  "maxLength": 20
                },
                "title": {
                  "type": "string",
                  "maxLength": 500
                },
                "status": {
                  "type": "string",
                  "maxLength": 40
                },
                "detail": {
                  "type": "string",
                  "maxLength": 500
                },
                "meta": {
                  "type": "string",
                  "maxLength": 500
                },
                "current": {
                  "type": "integer",
                  "minimum": 0
                },
                "total": {
                  "type": "integer",
                  "minimum": 0
                },
                "actions": {
                  "type": "array",
                  "items": {
                    "type": "string",
                    "maxLength": 20
                  },
                  "maxItems": 6
                }
              },
              "required": [
                "id",
                "kind",
                "title",
                "status",
                "detail",
                "meta",
                "current",
                "total",
                "actions"
              ]
            },
            "maxItems": 80
          }
        },
        "required": [
          "schemaVersion",
          "sessionID",
          "directory",
          "text",
          "ready",
          "token",
          "metrics",
          "items"
        ]
      }
    },
    read: {
      input: {
        type: 'object', additionalProperties: false,
        properties: { sessionID: { type: 'string', minLength: 1, maxLength: 256 } },
        required: ['sessionID'],
      },
      output: {
        type: 'object', additionalProperties: false,
        properties: {
          schemaVersion: { type: 'integer', const: 1 },
          sessionID: { type: 'string' }, directory: { type: 'string' },
          text: { type: 'string', maxLength: 4096 },
        },
        required: ['schemaVersion', 'sessionID', 'directory', 'text'],
      },
    },
  },
  events: {},
})
