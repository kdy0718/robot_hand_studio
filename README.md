# robot_hand_studio
studio for 3f and 5f hand
# robot_hand_studio

Universal, protocol-driven web control and 3D digital-twin studio for robotic hands, starting at `v1.0.0`.

## Architecture

- **Transport:** Web Serial with a mock implementation for development
- **Protocol:** Strictly Protocol P1 compatibility with tolerant `key=value` parsing
- **State:** Dynamic `Map<NodeId, NodeState>` node store
- **Kinematics:** `World -> Wrist -> Palm -> Fingers`
- **Viewer:** Three.js twin with primitive fallback and future STL mesh swaps
- **UI:** Controls, calibration, graphing, pose editing, raw CLI, and global E-STOP

## Protocol P1 compatibility

| Profile | Status | Notes |
| --- | --- | --- |
| 3-finger human | Initial target | Human finger layout |
| 3-finger 120-degree symmetric | Initial target | Symmetric finger layout |
| 5-finger human | Planned | Future profile and mesh support |
| Wrist module | Planned | Future kinematics module |

The authoritative protocol specification is [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md).

## USB dongle workflow

1. Connect a compatible USB serial dongle.
2. Select and connect the device through Web Serial.
3. Keep E-STOP enabled until the protocol reports a safe state.
4. Arm only after the controller is ready and confirmations are valid.

## Planned milestones

- **Stage 1:** Protocol P1 transport, parser, safety arbiter, and node state
- **Stage 2:** 3D digital twin, control table, calibration, graph, and CSV workflow
- **Stage 3:** 5-finger and wrist profile modules plus mesh/profile hot swaps
