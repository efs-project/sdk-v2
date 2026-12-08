// SPDX-License-Identifier: MIT
// The ABIs of contracts-v2 integrations/poll that this integration calls: GatedPoll (one account, one vote, behind a
// gate) and the gate seam, IEligibility. Written out by hand from the contracts' ABI; test/biomapper-artifacts checks
// them against the vendored artifact, entry by entry.
/** The GatedPoll functions this integration calls (contracts-v2 integrations/poll). */
export const gatedPollAbi = [
  {
    type: "function",
    name: "vote",
    inputs: [
      {
        name: "poll",
        type: "tuple",
        components: [
          { name: "author", type: "bytes32" },
          { name: "gate", type: "address" },
          { name: "scope", type: "bytes32" },
          { name: "choices", type: "uint16" },
          { name: "subject", type: "bytes32" },
        ],
      },
      { name: "choice", type: "uint16" },
    ],
    outputs: [{ name: "id", type: "bytes32" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "retract",
    inputs: [
      {
        name: "poll",
        type: "tuple",
        components: [
          { name: "author", type: "bytes32" },
          { name: "gate", type: "address" },
          { name: "scope", type: "bytes32" },
          { name: "choices", type: "uint16" },
          { name: "subject", type: "bytes32" },
        ],
      },
    ],
    outputs: [{ name: "id", type: "bytes32" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "tally",
    inputs: [
      {
        name: "poll",
        type: "tuple",
        components: [
          { name: "author", type: "bytes32" },
          { name: "gate", type: "address" },
          { name: "scope", type: "bytes32" },
          { name: "choices", type: "uint16" },
          { name: "subject", type: "bytes32" },
        ],
      },
    ],
    outputs: [
      { name: "id", type: "bytes32" },
      { name: "counts", type: "uint64[]" },
      { name: "total", type: "uint256" },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "choiceOf",
    inputs: [
      { name: "id", type: "bytes32" },
      { name: "voter", type: "address" },
    ],
    outputs: [
      { name: "voted", type: "bool" },
      { name: "choice", type: "uint16" },
    ],
    stateMutability: "view",
  },
  { type: "error", name: "BadChoices", inputs: [{ name: "choices", type: "uint16" }] },
  {
    type: "error",
    name: "ChoiceOutOfRange",
    inputs: [
      { name: "choice", type: "uint16" },
      { name: "choices", type: "uint16" },
    ],
  },
  {
    type: "error",
    name: "NotEligible",
    inputs: [
      { name: "account", type: "address" },
      { name: "gate", type: "address" },
      { name: "scope", type: "bytes32" },
    ],
  },
  { type: "error", name: "SameChoice", inputs: [{ name: "choice", type: "uint16" }] },
  { type: "error", name: "NoVote", inputs: [] },
] as const;

/** The gate seam (IEligibility). */
export const eligibilityAbi = [
  {
    type: "function",
    name: "eligible",
    inputs: [
      { name: "account", type: "address" },
      { name: "scope", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "view",
  },
] as const;
