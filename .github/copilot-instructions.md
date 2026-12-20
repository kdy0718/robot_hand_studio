# robot_hand_studio Repository Rules

## Project overview
robot_hand_studio is a universal, protocol-driven web control and 3D digital-twin studio for hand hardware. This repository does not store firmware or secrets.

## Protocol and architecture
- Follow `docs/protocol_p1_contract.md` strictly. Do not invent Protocol P1 fields or commands.
- Protocol P1 parsing must be tolerant: accept and ignore unknown or malformed tokens while preserving recognized `key=value` fields.
- Maintain a dynamic `Map<NodeId, NodeState>` model rather than hard-coding node identities.
- Preserve the kinematics root hierarchy `World -> Wrist -> Palm -> Fingers`.
- Target 3-finger human and 120-degree-symmetric hands at Stage 0, while keeping 5-finger and wrist modules architecture-ready.

## Safety-critical invariants
- Global E-STOP has priority over every normal or queued command.
- A stop request is effective only after `@TUNE STOP ACK` confirmation.
- Calibration is effective only after `@CAL EXIT CAL_OK` confirmation.
- `SGZERO -> SAVE` must clear the current state as required by the Protocol P1 contract.
- A reconnect always begins in `DISARMED` state.
- Do not add Wi-Fi or OTA credential UI.

## Required verification before commit
Run all of the following successfully:
1. `npm run typecheck`
2. `npm test`
3. `npm run build`

## Required edit summary
After edits, finish with this exact 3-line checklist:
1. Summary:
2. Verification:
3. Next:
