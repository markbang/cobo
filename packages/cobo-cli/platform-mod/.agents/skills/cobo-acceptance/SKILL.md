---
name: cobo-acceptance
description: "PM: scope a PRD, define acceptance checks or verify a milestone. 产品范围、验收标准与实测。"
---

# PM · test the promise

1. Identify the user, the problem and one complete flow. Read the relevant brief or existing requirements when available. Flag conflicts; distinguish agreed scope from proposed cuts.
2. For each must-have, define the starting state, action and observable pass condition. Include a failure and recovery path for the riskiest step. For example, after a failed submission, verify the draft survives and retry creates exactly one record.
3. For a spec, tie each milestone to a demonstrable outcome and these checks. Mark proposed checks as unrun. For actual acceptance, use available tools on an authorized test target, compare observed results with each condition and record the evidence. Never mark an inaccessible or unsafe test as passed.
4. State what can ship, what blocks it and the smallest retest for each gap. For a blocking scope choice, return the question to the assigning Bot or, on a direct request, use `cobo-decision`.
