# robot_hand_studio

<a id="korean"></a>

[한국어](#korean) | [English](#english)

`robot_hand_studio`는 모듈식 로봇 손 `robot_hand_3f`를 위한 브라우저 기반 디지털 트윈, 레이아웃 시뮬레이터, calibration/tune 도구 및 control studio이다.

주요 대상은 3-finger human hand와 120-degree symmetric gripper이며, 동적 `NodeId`와 profile 기반 구조로 5-finger 및 wrist 확장을 준비한다.

## 현재 목표와 firmware pairing

| 항목 | 목표 |
| --- | --- |
| 대상 하드웨어 | `robot_hand_3f`, 3-finger modular hand |
| Package version | `0.1.0-dev` |
| Main firmware | `v1.1.3` |
| Sub firmware | `v1.1.3` |
| Protocol | `PROTOCOL_VERSION = 1` (`P1`) frozen |
| Serial | `115200 8N1` |
| ESP-NOW packed wire | `MAGIC = 0x5248`, sequence, `msg_type`, `node_id`, protocol fields, CRC16-CCITT |
| CRC16-CCITT | polynomial `0x1021`, initial `0xFFFF`, no reflection/final XOR |
| Telemetry cadence | `10 Hz`, 100 ms |
| OTA | `CMD_ENTER_OTA` layout unchanged |

> [!WARNING]
> `v1.1.1`과 `v1.1.2`/`v1.1.3` 하드웨어를 혼합하지 말 것. 버전 간 SG90 coordinate convention과 MCP LUT angles가 다르다.

> [!IMPORTANT]
> Sub `v1.1.3`의 TB6612FNG `STBY`는 D3/GPIO4에서 제어되며 외부 10 kΩ pulldown을 가진다. 이것은 wire를 통한 추가 안전 토글이나 Studio 제어 항목이 아니다. 비연결 상태의 H-bridge coast / Hi-Z를 제공하는 non-wire hardware safety layer이며 active brake가 아니다.

권위 있는 P1 wire contract는 [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md)에 있다. 이 문서와 Studio의 protocol/mock/safety-gating layer(Stage 4-A)는 `firmware Main v1.1.3 / Sub v1.1.3`에 동기화되어 있다(`PROTOCOL_VERSION = 1` frozen).

## Stage 1부터 v1.0.0까지 개발 로드맵

| Stage | 목적 | 주요 deliverables | 현재 상태 |
| --- | --- | --- | --- |
| Stage 1 | Core communications, P1 protocol, safety middleware | `ITransport`, `WebSerialTransport`, `MockHandTransport`, tolerant P1 parser, `CommandArbiter`, `NodeStore` | Completed |
| Stage 2 | Kinematics, isolated analysis, 3D viewer foundation | `rhs_z_up_mm` FK, Gifu Hand III 4-bar PIP-DIP coupling, Web Worker grasp/workspace analysis, Three.js `HandViewer` | Completed |
| Stage 2.5 | 실 CAD 치수와 extension boundaries | real link dimensions, `moduleClearanceMm: 22 mm`, `OBSERVE_ONLY`, `AuxSensorStore`, `websocket`/`baudRate` transport boundaries | Completed |
| Stage 3 | 4-tab shell과 control/layout 제품화 | 4-tab `AppShell`, 공유 단일 `HandViewer`, `HardwareSession`/`HardwareActions`, `uiGating`, Control & Twin, Layout Lab, 두 hand profiles | Completed |
| Stage 4 (`v1.0.0_s4`) | `v1.1.3` sync, calibration/tune, graph/CLI | firmware sync, Tab 3 `Calibration & Tune`, Tab 4 `Graph & CLI`, uPlot realtime graph, guarded `RawCLI`, Mock `v1.1.3` simulation | Completed |
| Conditional Stage 5 (`v1.0.0_s5`) | actual physical bring-up에서 확인된 문제만 선별 hardening | `robot_hand_3f v1.1.5`, dual `TMAG5273`, motor/servo bring-up 이슈에 대한 선택적 수정 | Conditional |
| `v1.0.0` release gate | physical bring-up와 3D STL simulation sign-off | Stage 5 결과, final sign-off, official `v1.0.0` tag | Planned |

### Stage 1: Core Comms, Protocol & Safety Middleware

목적은 하드웨어 경로와 프로토콜 판독을 안전한 middleware 뒤로 격리하는 것이다.

- `ITransport`: `kind`, `isConnected()`, `connect()`, `disconnect()`, `sendLine()`, `onLine()`, `onStateChange()`를 제공하는 hardware-facing abstraction.
- `WebSerialTransport`: Chrome/Edge Web Serial API, `115200 8N1`, incremental CR/LF framing.
- `MockHandTransport`: virtual clock와 full P1 simulation을 제공하는 deterministic test/dev transport.
- P1 line parser:
  - `@TELEM`, `@CAL`, `@TUNE`, `STATUS`, boot/ERR/WARN/general log record 지원.
  - unknown/malformed token은 무시하거나 recognized `key=value`를 보존하는 tolerant parsing.
- `CommandArbiter`: P0 STOP 우선순위, P1 TUNE/CAL/MODE serialization, P2 POS/RAW coalescing, confirmation 및 timeout guard.
- `70 ms` CAL JOG stream과 physical stop/연결 상태에 따른 cancel.
- `NodeStore`: `Map<NodeId, NodeState>`로 node identity를 동적으로 관리.
- `NodeId`는 `1..5` 범위의 dynamic key이며 5-finger/wrist expansion을 전제로 한다.

Safety 핵심:

- transport write 성공만으로 STOP/CAL confirmation을 대체하지 않는다.
- global STOP은 matching `@TUNE ... cmd=STOP ... result=ACK` 확인 후만 confirmed가 된다.
- calibration exit은 `@CAL cmd=EXIT status=CAL_OK`를 받아야 confirmed가 된다.
- serial reconnect는 항상 `DISARMED`로 시작한다.
- `SGZERO -> SAVE`는 `SGZERO ACK` 후에만 `SAVE`를 전송하며, 두 단계 모두 독립적으로 persisted/timeout 상태를 관리한다.

### Stage 2: Kinematics, Analysis Worker & 3D Viewer Foundation

- 전방 운동학 좌표계는 `rhs_z_up_mm`이며 root hierarchy는 `World -> Wrist -> Palm -> Fingers`이다.
- Gifu Hand III planar 4-bar linkage로 PIP-DIP coupling을 계산한다.
- Three.js `HandViewer`가 procedural 3D rig와 telemetry-derived twin을 렌더링한다.
- `GraspWorkerClient`와 `graspWorker.ts`가 workspace/grasp/interference 계산을 isolated Web Worker에서 수행한다.
- analysis worker는 `ITransport` 또는 `CommandArbiter`를 import하거나 호출할 수 없다.

### Stage 2.5: Real CAD Dimensions & Extension Boundaries

실측/프로필 치수는 다음과 같다.

| 항목 | 값 |
| --- | --- |
| SG90 -> MCP | `44.5424 mm` |
| MCP -> PIP | `44 mm` |
| PIP -> DIP | `26 mm` |
| DIP -> Tip | `23.1457 mm` |
| `moduleClearanceMm` | `22 mm` |

추가 경계:

- `OBSERVE_ONLY` authority는 hardware motion을 비활성화하고 read-only 명령만 허용한다.
- `AuxSensorStore`는 Node/transport/arbiter와 분리된 bounded ring-buffer 저장소이다.
- `transportRegistry.ts`는 future `websocket` transport descriptor와 `baudRate` 선택을 위한 extension boundary를 제공한다.
- 현재 구현은 mock/serial 두 transport를 제공하며 websocket transport는 구현하지 않는다.

### Stage 3: 4-Tab Shell, Control & Twin, Layout Lab

Stage 3는 완료되었으며 4-tab composition과 profile-based twin을 제공한다.

1. `Control & Twin`
   - ARM/DISARM, local/observe authority, profile 선택, preset/custom pose, pose playback.
   - IDLE/PID/RAW mode entry, per-node PWM control, persistent E-STOP bar.
   - 3D digital twin과 전후 ghost rig를 표시한다.
2. `Layout Lab`
   - finger base XYZ/RPY 및 SG90/MCP/PIP joint limit 편집.
   - interference check, workspace overlap, virtual test-object grasp analysis.
   - A/B snapshot 비교와 profile JSON export.
   - preview pose와 draft profile은 메모리에서만 유지된다.
3. `Calibration & Tune`
   - sensor inspect, 4-point LUT, JOG/NUDGE/DIR, CAL/Tune/SGZERO save를 제공한다.
4. `Graph & CLI`
   - uPlot realtime graph, bounded ring buffer, CSV export와 guarded `RawCLI`를 제공한다.

완료된 hand profiles:

| Profile | 특성 |
| --- | --- |
| `3f_human` | Thumb opposed layout, human finger arrangement |
| `3f_sym120` | 120-degree symmetric, three symmetric fingers |

두 profile 모두 `moduleClearanceMm: 22`, MCP/PIP/DIP 실측 링크 치수, 0-DOF wrist와 common finger STL mesh를 포함한다.

공통 finger STL은 `public/assets/meshes/common/`의 `base.stl`, `first.stl`, `middle.stl`, `end.stl`이며, 두 profile의 `visuals.fingers`와 각 joint의 `meshAlignXyzRpy`에 통합되어 있다. 두 preset 파일의 palm/finger는 해당 mesh와 align된다.

현재 preset은 다음과 같다.

| Profile | Preset |
| --- | --- |
| `3f_human` | `Open`, `Pinch`, `Power Grip` (3 presets; `Tripod` 제거) |
| `3f_sym120` | `Open`, `Concentric Grip`, `Parallel Pinch` |

### Stage 4: `v1.1.3` Sync, Calibration & Tune, Graph & CLI

**상태: Completed.** Stage 4-A(`v1.1.3` protocol/mock/facade/gating 동기화: `MOCK_HUB_FW = v1.1.3`, `MOCK_NODE_FW = v1.1.3`)와 Stage 4-B UI를 모두 완료했다. Tab 3([src/ui/Calibration.ts](src/ui/Calibration.ts))의 calibration/tune flow와 Tab 4([src/ui/RealtimeGraph.ts](src/ui/RealtimeGraph.ts), [src/ui/RawCLI.ts](src/ui/RawCLI.ts))의 uPlot realtime graph 및 guarded `RawCLI`가 구현되어 있다.

목적은 Studio를 실제 `robot_hand_3f v1.1.3`와 protocol/firmware term에서 동기화하고 calibration/tuning/observation 기능을 완성하는 것이다.

#### 4.1 Firmware 및 protocol sync

- Mock firmware를 split reporting으로 갱신: `MOCK_HUB_FW = v1.1.3`, `MOCK_NODE_FW = v1.1.3`.
- Protocol P1 frozen: `PROTOCOL_VERSION = 1`, `MAGIC = 0x5248`, CRC16-CCITT, 10 Hz telemetry, `CMD_ENTER_OTA` unchanged.
- [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md)를 `v1.1.3` 기준으로 갱신한다.
- axis별 4-point LUT 단일 source를 적용한다.

| Axis | Point 0 | Point 1 | Point 2 | Point 3 | LUT 이름 |
| --- | --- | --- | --- | --- | --- |
| MCP, axis `A` | `0°` | `30°` | `60°` | `90°` | `CAL_POINT_DEG_BY_AXIS.A` |
| PIP, axis `B` | `0°` | `45°` | `90°` | `115°` | `CAL_POINT_DEG_BY_AXIS.B` |

#### 4.2 Tab 3: `Calibration & Tune`

권장 calibration 화면 흐름:

1. `Sensor Inspect (Read-Only)`는 기본 상태로 동작하며 `ARMED`와 Motion Locked가 동시에 유지되어야 한다.
2. `Motion Unlock`은 명시적 확인 후에만 calibration motion을 허용한다.
3. `CAL ENTER <id> <A|B>`로 sensor/axis calibration을 시작한다.
4. `SENS_A_OK` 또는 `SENS_B_OK`와 100 ms `@CAL` stream의 `bx/by/bz`를 관찰한다.
5. CAL JOG는 Arbiter의 `70 ms` refresh를 사용하고, release/focus loss에서 axis PWM `0`을 송출한다.
6. NUDGE는 `15–120 ms` preset으로 제공하며 inline `DIR`로 motor/sensor 방향을 확인한다.
7. 네 점을 모두 capture한 뒤 `CAL SAVE`를 전송한다.
   - save 조건은 `mask=0x0F`
   - 성공 확인은 `CAL_OK`
   - 실패하면 NVS를 저장하지 않는다.
8. `CAL EXIT <id>`는 `CAL_OK`로만 성공 확정한다.

Tune 화면은 다음 계측값을 profile-driven Control Table로 제공한다.

| 항목 | 허용 범위/규칙 |
| --- | --- |
| PID | axis별 `kp/ki/kd`, node `0..1000` |
| PWM | signed axis value `-1000..1000` 또는 tune `0..1000` min/max 규칙 |
| LIM | MCP/PIP link limit profile 및 hardware range |
| STALL | `pwm=0..1000`, `ms=20..5000` |
| MCP | `0..90°` |
| PIP | `0..115°` |
| SG90, F1 | `-10..90°` |
| SG90, F2/F3 | `-25..25°` |
| Hub guard | `-25..90°` |
| SGZERO | `-45..+45°` |
| DIR | motor/sensor sign은 `+1` 또는 `-1` |

`Tune SAVE`와 `SGZERO -> SAVE`는 분리된 sequence로 관리한다. 후자는 반드시 `SGZERO ACK`를 기다린 뒤 `SAVE`를 전송하고, `SAVE ACK`만 NVS persistence 성공으로 간주한다.

#### 4.3 Tab 4: `Graph & CLI`

Realtime graph:

- uPlot을 사용한 10 Hz telemetry visualization.
- `NodeStore.subscribeEvents()`로 event 구독.
- monotonic arrival timestamp를 X축으로 사용.
- bounded ring buffer로 메모리 상한을 유지.
- CSV export 제공.
- `sg90`은 실제 측정값이 아니라 *slew-limited commanded/emitted angle*로 명시한다.
- MCP는 axis A/PWM A, PIP-DIP는 axis B/PWM B로 시각화한다.

RawCLI:

- admin verb 차단: `WIFI`, `OTA`, `CH`, `SETWIFI`, `SETID`, `SETCH`.
- `SCAN`, `REBOOT`, `STOP`를 차단한다.
- `PID`, `PWM`, `LIM`, `STALL`, `DIR`, `SGZERO`, `CLRSTALL`, `SAVE`, `CAL`, `POS`, `RAW`, `MODE`, `STOP` 등 structured API를 직접 우회하는 line passthrough를 차단한다.
- `TELEM OFF`는 `local` authority에서만 허용하고 UI에 impact notice를 표시한다.
- `OBSERVE_ONLY`에서는 read-only allowlist만 허용한다:
  - `STATUS`
  - `HELP`
  - `?`
  - `TELEM <1-5|ALL>`
- unknown/malformed CLI 입력은 허용하지 않고 안전한 규격된 결과만 반환한다.

### 현재 Release 상태와 조건부 Stage 5 Roadmap

현재 `main`은 Stage 4와 3D STL simulation preview를 제공하며 GitHub Pages의 pre-`v1.0.0` 상태이다.

공통 finger STL은 이미 저장소에 통합되어 `3f_human.json`과 `3f_sym120.json`의 3-finger rig에서 align되어 표시된다. 다만 이는 physical hardware validation을 완료한 official release를 의미하지 않는다.

conditional Stage 5(`v1.0.0_s5`)는 실제 hardware bring-up와 공식 `v1.0.0` 전의 선별 hardening 단계이다.

1. Phase 1에서는 dual `TMAG5273` sensor bring-up 문제를 확인한다.
2. Phase 2에서는 motor/servo bring-up 문제를 확인한다.
3. 실제로 발생한 이슈만 Stage 5에서 수정한다.
4. `robot_hand_3f v1.1.5`와의 compatibility issue가 확인되면 그 범위로 조건부 대응한다.
5. 모든 실행 이슈와 P1/safety/sign-off를 통과한 뒤 official `v1.0.0`만 태그한다.

## Final feature summary

### 4-tab architecture

| Tab | 구현 상태 | 주요 기능 |
| --- | --- | --- |
| Control & Twin | Completed | profile/preset/pose control, 3D twin, PID/RAW/IDLE, E-STOP/arm gating |
| Layout Lab | Completed | base pose/joint limit edit, interference/workspace/grasp, A/B snapshot, JSON export |
| Calibration & Tune | Completed | sensor inspect, 4-point LUT, JOG/NUDGE/DIR, CAL/Tune/SGZERO save |
| Graph & CLI | Completed | uPlot realtime graph, ring buffer, CSV, guarded RawCLI |

### Hand profiles

| Profile | Type | Node | Clearance | 주요 범위 |
| --- | --- | --- | --- | --- |
| `3f_human` | asymmetric human/thumb opposed | F1 Thumb, F2 Index, F3 Middle | `22 mm` | F1 SG90 `-10..90°`, F2/F3 SG90 `-25..25°` |
| `3f_sym120` | 120-degree symmetric | F1/F2/F3 symmetric | `22 mm` | symmetric SG90 ranges |

공통 링크와 관절:

| 항목 | 값 |
| --- | --- |
| Coordinate | `rhs_z_up_mm` |
| Root hierarchy | `World -> Wrist -> Palm -> Fingers` |
| SG90 -> MCP | `44.5424 mm` |
| MCP -> PIP | `44 mm` |
| PIP -> DIP | `26 mm` |
| DIP -> Tip | `23.1457 mm` |
| MCP | `0..90°` |
| PIP | `0..115°` |
| DIP | PIP-DIP four-bar coupling |
| Wrist | 0-DOF architecture |

### Technical parameters

| 항목 | 값 |
| --- | --- |
| Serial | `115200 8N1` |
| Telemetry | `100 ms`, `10 Hz` |
| P2 POS/RAW flush | `100 ms` |
| CAL JOG stream | `70 ms` |
| NUDGE | `15..120 ms` |
| Host tune timeout | `2000 ms` |
| SAVE timeout | `3000 ms` |
| CAL timeout | `800 ms` |
| CAL SAVE timeout | `2500 ms` |
| SGZERO -> SAVE overall timeout | `4000 ms` |
| STOP host timeout | `2000 ms` |
| Node identity | `1..5` dynamic `Map` |

## Safety and architecture invariants

### Single UI-to-hardware facade

```text
UI
  -> HardwareSession / HardwareActions
  -> CommandArbiter
  -> ITransport
  -> WebSerialTransport 또는 MockHandTransport
```

- UI tab은 `CommandArbiter` 또는 `ITransport`를 직접 import하지 않는다.
- 모든 Arbiter call은 `HardwareSession.act()`의 `async try-await-catch` 경로로 실행한다.
- transport의 `onLine()`와 store ingest는 Arbiter에 한 번만 연결한다.
- UI tab은 duplicate `transport.onLine()` subscription을 만들지 않는다.
- `NodeStore`는 `NodeId (1..5)`를 key로 하는 dynamic `Map`이다.

### Authority and arm state

- `OBSERVE_ONLY`에서는 global E-STOP이 항상 active이다.
- `OBSERVE_ONLY`는 새 motion을 막고 buffered/unsent local write를 제거하며, read-only allowlist만 허용한다.
- serial reconnect는 항상 `DISARMED`이다.
- ARM은 명시적 opt-in이다. transport write 성공이 motion arm 또는 confirmation을 의미하지 않는다.

`DISARM`과 physical `STOP`은 서로 다르다.

- `disarmMotion()`은 새 UI command와 buffered motion을 차단할 뿐이다.
- 이 호출은 physical `STOP`을 송출하거나 물리적 halt/STBY=LOW를 확인하지 않는다.
- physical stop confirmation은 오직 matching `@TUNE ... cmd=STOP result=ACK`이다.
- Emergency stop UI는 local latch와 동시에 Arbiter STOP을 전송한다.

### JOG safety lifecycle

CAL JOG는 Arbiter의 `70 ms` refresh를 재사용하며 UI에 별도 `setInterval`을 만들지 않는다.

다음 이벤트가 발생하면 JOG를 즉시 release하고 pending sequence를 취소한다.

- `pointerup`
- `pointerleave`
- `pointercancel`
- `touchcancel`
- `blur`
- `visibilitychange`
- `Esc`
- tab-node-axis switch
- `disconnect`
- `DISARM`
- E-STOP
- authority change

### Layout Lab isolation

- Layout Lab과 analysis worker는 communication/arbiter module을 import하지 않는다.
- draft profile, preview pose, snapshot은 local in-memory state이다.
- interference/workspace/grasp 분석은 hardware에 전송되지 않는다.

## Hardware bring-up workflow (`v1.1.3` + Stage 4)

아래 순서는 motor disconnected sensor inspect에서 시작해 N20 연결과 calibration/tune까지 진행한다.

### Phase 1: Motor-Disconnected Sensor Inspect

1. Studio에서 firmware `v1.1.3` pair를 확인하고 Web Serial로 hub에 연결한다.
2. 모터 전원이 해제된 상태에서 `ARMED`를 선택하고 Motion Locked를 유지한다.
3. 대상 node에 대해 `CAL ENTER <id> A` 또는 `CAL ENTER <id> B`를 전송한다.
4. `SENS_A_OK`/`SENS_B_OK`를 확인한다.
5. 100 ms `@CAL` stream을 관찰하고 `bx`, `by`, `bz`가 유효한지 확인한다.
6. 더미 sensor값이나 임의 값으로 calibration을 진행하지 않는다.
7. `CAL EXIT <id>`를 전송한다.
8. 성공 확인을 받지 않고 종료하거나 dummy LUT를 NVS에 저장하지 않는다.

### Phase 2-A: SG90 `0°` Neutral Horn Alignment

> [!WARNING]
> `RAW <id> 0 0`(`N20 ZERO`)은 N20 A/B PWM만 `0`으로 만든다. **SG90 target이나 neutral 위치를 설정, 이동, 검증하지 않으므로** neutral 정렬 명령으로 사용하지 않는다.

1. N20 모터 전원을 분리한 상태로 시작한다. `STBY`는 firmware가 제어하며 N20 축에 0이 아닌 PWM이 출력되면 HIGH가 되므로, `STBY=LOW`를 전원 분리 대신으로 간주하지 않는다.
2. SG90이 실제로 구동 중이어야 한다: `FAILSAFE`가 없는 `PID` 또는 `RAW` mode(`SG90 Ready`).
3. relative target `sg90_deg = 0`을 보낸다. 예: `POS <id> 0 <mcp_deg> <pip_deg>` (Studio에서는 해당 finger의 SG90 값을 `0`으로 설정). 아래가 이때의 물리 neutral이다.

| Finger | physical neutral |
| --- | --- |
| F1 | `50°` |
| F2 | `90°` |
| F3 | `90°` |

4. SG90 horn을 물리 neutral에 맞춘다.
5. `STOP ALL`을 보내고 confirmed(`@TUNE ... cmd=STOP result=ACK`)를 확인한다.
6. 확인 후에만 N20 전원을 연결한다.

### Phase 2-B: 4-Point LUT and tuning

1. 대상 node에 `CAL ENTER <id> <A|B>`를 전송한다.
2. low-PWM `NUDGE`로 작은 움직임만 확인한다.
3. inline `DIR` check로 motor/sensor sign을 검증한다.
4. `CAL JOG` 또는 NUDGE를 사용해 각 point를 천천히 접근한다.
5. axis별 지정 angle에서 `CAL CAP`을 수행한다.
   - MCP: `0°`, `30°`, `60°`, `90°`
   - PIP: `0°`, `45°`, `90°`, `115°`
6. 네 point를 모두 capture한 뒤 `CAL SAVE <id> <A|B>`를 전송한다.
7. 응답의 `mask=0x0F`와 `CAL_OK`를 확인한다.
8. `CAL EXIT <id>`로 calibration mode를 종료한다.
9. `CAL EXIT`에서 `CAL_OK`를 확인한다.
10. 필요 시 `SGZERO <id> <offset>`를 전송하고 ACK를 받은 뒤 `SAVE <id>`를 전송한다.
11. 마지막으로 axis별 `PID`, `PWM`, `LIM`, `STALL`을 tuning하고 `SAVE`로 persistent configuration을 저장한다.

## Project directory structure

```text
robot_hand_studio/
├─ docs/
│  └─ protocol_p1_contract.md
├─ public/
│  └─ assets/
│     ├─ profiles/
│     │  ├─ 3f_human.json
│     │  └─ 3f_sym120.json
│     └─ meshes/
│        ├─ common/
│        │  ├─ base.stl
│        │  ├─ first.stl
│        │  ├─ middle.stl
│        │  └─ end.stl
│        ├─ 3f_human/.gitkeep
│        └─ 3f_sym120/.gitkeep
├─ src/
│  ├─ analysis/
│  │  ├─ graspAnalyzer.ts
│  │  ├─ graspTasks.ts
│  │  ├─ graspWorker.ts
│  │  └─ graspWorkerClient.ts
│  ├─ core/
│  │  ├─ auxSensorStore.ts
│  │  ├─ interpolator.ts
│  │  ├─ kinematics.ts
│  │  ├─ linkage.ts
│  │  ├─ nodeStore.ts
│  │  ├─ poseEngine.ts
│  │  └─ profileSchema.ts
│  ├─ protocol/
│  │  ├─ arbiter.ts
│  │  ├─ parser.ts
│  │  └─ types.ts
│  ├─ transport/
│  │  ├─ mockHand.ts
│  │  ├─ types.ts
│  │  └─ webSerial.ts
│  ├─ ui/
│  │  ├─ AppShell.ts
│  │  ├─ Calibration.ts
│  │  ├─ RealtimeGraph.ts
│  │  ├─ RawCLI.ts
│  │  ├─ LayoutLab.ts
│  │  ├─ hardwareSession.ts
│  │  ├─ uiGating.ts
│  │  └─ ...
│  ├─ viewer/
│  │  ├─ handRig.ts
│  │  ├─ handViewer.ts
│  │  ├─ meshLoader.ts
│  │  └─ statusColors.ts
│  ├─ main.ts
│  └─ style.css
├─ tests/
├─ package.json
└─ README.md
```

`public/assets/meshes/common/`에는 실제 finger STL `base.stl`, `first.stl`, `middle.stl`, `end.stl`이 있다. 두 3-finger profile은 이를 사용하며, 각 profile의 palm mesh 경로는 별도의 placeholder인 `3f_human/.gitkeep`과 `3f_sym120/.gitkeep` 아래에 확장할 수 있다.

## Local development

### Requirements

- Node.js와 npm
- Chrome 또는 Edge
- Web Serial API를 사용할 경우 HTTPS 또는 `localhost`
- Windows PowerShell에서는 npm 실행에 `npm.cmd` 사용 가능

예:

```powershell
npm.cmd install
npm.cmd run dev
```

### Verified npm scripts

| Script | 명령 | 용도 |
| --- | --- | --- |
| `dev` | `vite` | development server 실행 |
| `build` | `tsc --noEmit && vite build` | typecheck와 production build |
| `preview` | `vite preview` | production build preview |
| `test` | `vitest run` | test suite 한 번 실행 |
| `test:watch` | `vitest` | test watch mode |
| `typecheck` | `tsc --noEmit` | TypeScript typecheck |

PowerShell에서는 위 명령을 `npm.cmd run dev`, `npm.cmd run typecheck`, `npm.cmd test`, `npm.cmd run build` 또는 `npm.cmd run preview`처럼 실행할 수 있다.

로컬 개발은 기본적으로 Mock Hand를 사용하므로 실제 Web Serial hardware 없이도 UI와 P1 mock behavior를 검증할 수 있다. 실제 hardware 연결은 browser Web Serial API가 지원되는 Chrome/Edge 환경에서 수행한다.

Mock 구현은 `robot_hand_3f v1.1.3` (Protocol P1) 호환성 기준으로 구성되어 있으며, 전체 npm 검증을 통과한 상태이다.

---

<a id="english"></a>

# robot_hand_studio (English)

[한국어](#korean) | [English](#english)

`robot_hand_studio` is a browser-based digital twin, layout simulator, calibration/tune tool, and control studio for the modular robot hand `robot_hand_3f`.

Its primary targets are the 3-finger human hand and 120-degree symmetric gripper. The dynamic `NodeId` model and profile-based structure prepare the architecture for 5-finger and wrist expansion.

## Current goals and firmware pairing

| Item | Target |
| --- | --- |
| Target hardware | `robot_hand_3f`, 3-finger modular hand |
| Package version | `0.1.0-dev` |
| Main firmware | `v1.1.3` |
| Sub firmware | `v1.1.3` |
| Protocol | `PROTOCOL_VERSION = 1` (`P1`) frozen |
| Serial | `115200 8N1` |
| ESP-NOW packed wire | `MAGIC = 0x5248`, sequence, `msg_type`, `node_id`, protocol fields, CRC16-CCITT |
| CRC16-CCITT | polynomial `0x1021`, initial `0xFFFF`, no reflection/final XOR |
| Telemetry cadence | `10 Hz`, 100 ms |
| OTA | `CMD_ENTER_OTA` layout unchanged |

> [!WARNING]
> Do not mix `v1.1.1` hardware with `v1.1.2` or `v1.1.3` hardware. The SG90 coordinate convention and MCP LUT angles differ between versions.

> [!IMPORTANT]
> The Sub `v1.1.3` TB6612FNG `STBY` is controlled on D3/GPIO4 and has an external 10 kΩ pulldown. This is not an additional wire-controlled safety toggle or Studio control item. It is a non-wire hardware safety layer that provides H-bridge coast/Hi-Z when disconnected, not active braking.

The authoritative P1 wire contract is defined in [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md). This document and the Studio protocol/mock/safety-gating layer (Stage 4-A) are synchronized with `firmware Main v1.1.3 / Sub v1.1.3` (`PROTOCOL_VERSION = 1` frozen).

## Development roadmap from Stage 1 to v1.0.0

| Stage | Purpose | Major deliverables | Current status |
| --- | --- | --- | --- |
| Stage 1 | Core communications, P1 protocol, safety middleware | `ITransport`, `WebSerialTransport`, `MockHandTransport`, tolerant P1 parser, `CommandArbiter`, `NodeStore` | Completed |
| Stage 2 | Kinematics, isolated analysis, 3D viewer foundation | `rhs_z_up_mm` FK, Gifu Hand III 4-bar PIP-DIP coupling, Web Worker grasp/workspace analysis, Three.js `HandViewer` | Completed |
| Stage 2.5 | Real CAD dimensions and extension boundaries | real link dimensions, `moduleClearanceMm: 22 mm`, `OBSERVE_ONLY`, `AuxSensorStore`, `websocket`/`baudRate` transport boundaries | Completed |
| Stage 3 | 4-tab shell and control/layout productization | 4-tab `AppShell`, shared single `HandViewer`, `HardwareSession`/`HardwareActions`, `uiGating`, Control & Twin, Layout Lab, two hand profiles | Completed |
| Stage 4 (`v1.0.0_s4`) | `v1.1.3` sync, calibration/tune, graph/CLI | firmware sync, Tab 3 `Calibration & Tune`, Tab 4 `Graph & CLI`, uPlot realtime graph, guarded `RawCLI`, Mock `v1.1.3` simulation | Completed |
| Conditional Stage 5 (`v1.0.0_s5`) | Selectively harden only issues found during real bring-up | `robot_hand_3f v1.1.5`, dual `TMAG5273`, and motor/servo bring-up issues | Conditional |
| `v1.0.0` release gate | Physical bring-up and 3D STL simulation sign-off | Stage 5 result, final sign-off, official `v1.0.0` tag | Planned |

### Stage 1: Core Comms, Protocol & Safety Middleware

The goal is to isolate the hardware path and protocol parsing behind a safe middleware layer.

- `ITransport`: hardware-facing abstraction with `kind`, `isConnected()`, `connect()`, `disconnect()`, `sendLine()`, `onLine()`, and `onStateChange()`.
- `WebSerialTransport`: Chrome/Edge Web Serial API with `115200 8N1` and incremental CR/LF framing.
- `MockHandTransport`: deterministic test/development transport with a virtual clock and full P1 simulation.
- P1 line parser:
  - supports `@TELEM`, `@CAL`, `@TUNE`, `STATUS`, boot/ERR/WARN/general log records.
  - tolerant parsing ignores unknown/malformed tokens while preserving recognized `key=value` fields.
- `CommandArbiter`: P0 STOP priority, P1 TUNE/CAL/MODE serialization, P2 POS/RAW coalescing, confirmation, and timeout guards.
- `70 ms` CAL JOG streaming and cancellation based on physical stop/connection state.
- `NodeStore`: dynamically manages node identities with `Map<NodeId, NodeState>`.
- `NodeId` is a dynamic key from `1..5`, enabling 5-finger/wrist expansion.

Safety essentials:

- Successful transport writes do not replace STOP/CAL confirmation.
- A global STOP becomes confirmed only after a matching `@TUNE ... cmd=STOP ... result=ACK`.
- Calibration exit becomes confirmed only after `@CAL cmd=EXIT status=CAL_OK`.
- A serial reconnect always starts in `DISARMED`.
- `SGZERO -> SAVE` sends `SAVE` only after `SGZERO ACK`; persistence and timeout states are tracked independently.

### Stage 2: Kinematics, Analysis Worker & 3D Viewer Foundation

- The forward-kinematics coordinate frame is `rhs_z_up_mm`; the root hierarchy is `World -> Wrist -> Palm -> Fingers`.
- A Gifu Hand III planar 4-bar linkage calculates PIP-DIP coupling.
- The Three.js `HandViewer` renders the procedural 3D rig and telemetry-derived digital twin.
- `GraspWorkerClient` and `graspWorker.ts` perform workspace/grasp/interference calculations in an isolated Web Worker.
- The analysis worker does not import or call `ITransport` or `CommandArbiter`.

### Stage 2.5: Real CAD Dimensions & Extension Boundaries

The measured/profile dimensions are:

| Item | Value |
| --- | --- |
| SG90 -> MCP | `44.5424 mm` |
| MCP -> PIP | `44 mm` |
| PIP -> DIP | `26 mm` |
| DIP -> Tip | `23.1457 mm` |
| `moduleClearanceMm` | `22 mm` |

Additional boundaries:

- `OBSERVE_ONLY` disables hardware motion and permits only read-only commands.
- `AuxSensorStore` is a bounded ring-buffer store separate from Node, transport, and arbiter.
- `transportRegistry.ts` provides an extension boundary for a future `websocket` transport descriptor and `baudRate` selection.
- The current implementation provides mock and serial transports; it does not implement websocket transport.

### Stage 3: 4-Tab Shell, Control & Twin, Layout Lab

Stage 3 is completed and provides the 4-tab composition and profile-based twin.

1. `Control & Twin`
   - ARM/DISARM, local/observe authority, profile selection, preset/custom pose, pose playback.
   - IDLE/PID/RAW mode entry, per-node PWM control, persistent E-STOP bar.
   - 3D digital twin and front/back ghost rig.
2. `Layout Lab`
   - Finger base XYZ/RPY and SG90/MCP/PIP joint-limit editing.
   - Interference checks, workspace overlap, and virtual test-object grasp analysis.
   - A/B snapshot comparison and profile JSON export.
   - Preview poses and draft profiles remain in memory only.
3. `Calibration & Tune`
   - Provides sensor inspect, 4-point LUT, JOG/NUDGE/DIR, and CAL/Tune/SGZERO save flows.
4. `Graph & CLI`
   - Provides uPlot realtime graph, bounded ring buffer, CSV export, and guarded `RawCLI`.

Completed hand profiles:

| Profile | Characteristics |
| --- | --- |
| `3f_human` | Thumb-opposed layout and human finger arrangement |
| `3f_sym120` | 120-degree symmetric gripper with three symmetric fingers |

Both profiles include `moduleClearanceMm: 22`, measured MCP/PIP/DIP link dimensions, a 0-DOF wrist, and common finger STL meshes.

Common finger STL meshes are in `public/assets/meshes/common/` as `base.stl`, `first.stl`, `middle.stl`, and `end.stl`. They are integrated into `visuals.fingers` in both profile JSON files with matching `meshAlignXyzRpy` values.

Current presets:

| Profile | Presets |
| --- | --- |
| `3f_human` | `Open`, `Pinch`, `Power Grip` (3 presets; `Tripod` removed) |
| `3f_sym120` | `Open`, `Concentric Grip`, `Parallel Pinch` |

### Stage 4: `v1.1.3` Sync, Calibration & Tune, Graph & CLI

**Status: Completed.** Stage 4-A (`v1.1.3` protocol/mock/facade/gating synchronization: `MOCK_HUB_FW = v1.1.3`, `MOCK_NODE_FW = v1.1.3`) and Stage 4-B UI are complete. Tab 3 ([src/ui/Calibration.ts](src/ui/Calibration.ts)) provides calibration/tune flows, and Tab 4 ([src/ui/RealtimeGraph.ts](src/ui/RealtimeGraph.ts), [src/ui/RawCLI.ts](src/ui/RawCLI.ts)) provides the uPlot realtime graph and guarded `RawCLI`.

The objective is to synchronize the Studio with real `robot_hand_3f v1.1.3` in protocol and firmware terms and complete calibration, tuning, and observation features.

#### 4.1 Firmware and protocol sync

- Updated Mock firmware reporting: `MOCK_HUB_FW = v1.1.3`, `MOCK_NODE_FW = v1.1.3`.
- Protocol P1 frozen: `PROTOCOL_VERSION = 1`, `MAGIC = 0x5248`, CRC16-CCITT, 10 Hz telemetry, `CMD_ENTER_OTA` unchanged.
- [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md) is maintained for `v1.1.3`.
- One 4-point LUT source is applied per axis.

| Axis | Point 0 | Point 1 | Point 2 | Point 3 | LUT name |
| --- | --- | --- | --- | --- | --- |
| MCP, axis `A` | `0°` | `30°` | `60°` | `90°` | `CAL_POINT_DEG_BY_AXIS.A` |
| PIP, axis `B` | `0°` | `45°` | `90°` | `115°` | `CAL_POINT_DEG_BY_AXIS.B` |

#### 4.2 Tab 3: `Calibration & Tune`

Recommended calibration flow:

1. `Sensor Inspect (Read-Only)` is the default state and keeps both `ARMED` and Motion Locked.
2. `Motion Unlock` permits calibration motion only after explicit confirmation.
3. Start sensor/axis calibration with `CAL ENTER <id> <A|B>`.
4. Observe `SENS_A_OK` or `SENS_B_OK` and `bx/by/bz` in the 100 ms `@CAL` stream.
5. CAL JOG uses the Arbiter `70 ms` refresh and emits axis PWM `0` on release or focus loss.
6. NUDGE provides `15–120 ms` presets and inline `DIR` for motor/sensor direction checks.
7. Capture all four points, then send `CAL SAVE`.
   - save condition: `mask=0x0F`
   - success confirmation: `CAL_OK`
   - on failure, do not write NVS.
8. `CAL EXIT <id>` succeeds only on `CAL_OK`.

The Tune view exposes profile-driven Control Table values:

| Item | Allowed range/rule |
| --- | --- |
| PID | per-axis `kp/ki/kd`, node `0..1000` |
| PWM | signed axis value `-1000..1000` or tune `0..1000` min/max rule |
| LIM | MCP/PIP link limits and hardware range |
| STALL | `pwm=0..1000`, `ms=20..5000` |
| MCP | `0..90°` |
| PIP | `0..115°` |
| SG90, F1 | `-10..90°` |
| SG90, F2/F3 | `-25..25°` |
| Hub guard | `-25..90°` |
| SGZERO | `-45..+45°` |
| DIR | motor/sensor sign: `+1` or `-1` |

`Tune SAVE` and `SGZERO -> SAVE` are separate sequences. The latter waits for `SGZERO ACK` before sending `SAVE`, and only `SAVE ACK` is treated as successful NVS persistence.

#### 4.3 Tab 4: `Graph & CLI`

Realtime graph:

- Uses uPlot for 10 Hz telemetry visualization.
- Subscribes through `NodeStore.subscribeEvents()`.
- Uses monotonic arrival timestamps on the X-axis.
- Uses a bounded ring buffer to cap memory.
- Provides CSV export.
- Explicitly identifies `sg90` as slewed-limited commanded/emitted angle, not a measured value.
- Visualizes MCP as axis A/PWM A and PIP-DIP as axis B/PWM B.

RawCLI:

- Blocks admin verbs: `WIFI`, `OTA`, `CH`, `SETWIFI`, `SETID`, `SETCH`.
- Blocks `SCAN`, `REBOOT`, and `STOP`.
- Blocks passthrough forms that bypass structured APIs: `PID`, `PWM`, `LIM`, `STALL`, `DIR`, `SGZERO`, `CLRSTALL`, `SAVE`, `CAL`, `POS`, `RAW`, `MODE`, `STOP`.
- Allows `TELEM OFF` only from local authority and shows an impact notice in the UI.
- Under `OBSERVE_ONLY`, permits only the read-only allowlist:
  - `STATUS`
  - `HELP`
  - `?`
  - `TELEM <1-5|ALL>`
- Rejects unknown/malformed CLI input and returns only safe, structured results.

### Current release status and conditional Stage 5 roadmap

The `main` branch currently serves the Stage 4 plus 3D STL simulation preview on GitHub Pages as a pre-`v1.0.0` state.

The common finger STL meshes are integrated in the repository and aligned in the 3-finger rigs of `3f_human.json` and `3f_sym120.json`. This does not yet imply completed physical-hardware validation or an official release.

Conditional Stage 5 (`v1.0.0_s5`) is the selective hardening phase after real hardware bring-up and before the official `v1.0.0` release.

1. Phase 1 checks dual `TMAG5273` sensor bring-up issues.
2. Phase 2 checks motor/servo bring-up issues.
3. Stage 5 changes only issues that are actually triggered.
4. Applies conditional compatibility work with `robot_hand_3f v1.1.5` only to identified issues.
5. Tags the official `v1.0.0` only after bring-up, P1/safety, and sign-off pass.

## Final feature summary

### 4-tab architecture

| Tab | Implementation status | Main features |
| --- | --- | --- |
| Control & Twin | Completed | profile/preset/pose control, 3D twin, PID/RAW/IDLE, E-STOP/arm gating |
| Layout Lab | Completed | base pose/joint-limit edit, interference/workspace/grasp, A/B snapshot, JSON export |
| Calibration & Tune | Completed | sensor inspect, 4-point LUT, JOG/NUDGE/DIR, CAL/Tune/SGZERO save |
| Graph & CLI | Completed | uPlot realtime graph, ring buffer, CSV, guarded RawCLI |

### Hand profiles

| Profile | Type | Node | Clearance | Main range |
| --- | --- | --- | --- | --- |
| `3f_human` | asymmetric human/thumb-opposed | F1 Thumb, F2 Index, F3 Middle | `22 mm` | F1 SG90 `-10..90°`, F2/F3 SG90 `-25..25°` |
| `3f_sym120` | 120-degree symmetric | F1/F2/F3 symmetric | `22 mm` | symmetric SG90 ranges |

Common links and joints:

| Item | Value |
| --- | --- |
| Coordinate | `rhs_z_up_mm` |
| Root hierarchy | `World -> Wrist -> Palm -> Fingers` |
| SG90 -> MCP | `44.5424 mm` |
| MCP -> PIP | `44 mm` |
| PIP -> DIP | `26 mm` |
| DIP -> Tip | `23.1457 mm` |
| MCP | `0..90°` |
| PIP | `0..115°` |
| DIP | PIP-DIP four-bar coupling |
| Wrist | 0-DOF architecture |

### Technical parameters

| Item | Value |
| --- | --- |
| Serial | `115200 8N1` |
| Telemetry | `100 ms`, `10 Hz` |
| P2 POS/RAW flush | `100 ms` |
| CAL JOG stream | `70 ms` |
| NUDGE | `15..120 ms` |
| Host tune timeout | `2000 ms` |
| SAVE timeout | `3000 ms` |
| CAL timeout | `800 ms` |
| CAL SAVE timeout | `2500 ms` |
| SGZERO -> SAVE overall timeout | `4000 ms` |
| STOP host timeout | `2000 ms` |
| Node identity | dynamic `Map` with `1..5` |

## Safety and architecture invariants

### Single UI-to-hardware facade

```text
UI
  -> HardwareSession / HardwareActions
  -> CommandArbiter
  -> ITransport
  -> WebSerialTransport or MockHandTransport
```

- UI tabs do not directly import `CommandArbiter` or `ITransport`.
- Every Arbiter call follows `HardwareSession.act()`'s `async try-await-catch` path.
- `transport.onLine()` and store ingestion connect to the Arbiter exactly once.
- UI tabs do not create duplicate `transport.onLine()` subscriptions.
- `NodeStore` uses a dynamic `Map` keyed by `NodeId (1..5)`.

### Authority and arm state

- Global E-STOP is always active under `OBSERVE_ONLY`.
- `OBSERVE_ONLY` blocks new motion, removes buffered/unsent local writes, and permits only the read-only allowlist.
- A serial reconnect always starts in `DISARMED`.
- ARM is explicit opt-in. A successful transport write does not imply motion arm or confirmation.

`DISARM` and physical `STOP` are different.

- `disarmMotion()` blocks new UI commands and buffered motion only.
- It does not emit physical `STOP` or confirm physical halt/STBY=LOW.
- Physical stop confirmation is only a matching `@TUNE ... cmd=STOP result=ACK`.
- The Emergency stop UI sends Arbiter STOP together with a local latch.

### JOG safety lifecycle

CAL JOG reuses the Arbiter `70 ms` refresh and does not create a separate UI `setInterval`.

JOG is released immediately and pending sequences are cancelled on:

- `pointerup`
- `pointerleave`
- `pointercancel`
- `touchcancel`
- `blur`
- `visibilitychange`
- `Esc`
- tab-node-axis switch
- `disconnect`
- `DISARM`
- E-STOP
- authority change

### Layout Lab isolation

- Layout Lab and the analysis worker do not import communication/arbiter modules.
- Draft profiles, preview poses, and snapshots remain local in-memory state.
- Interference/workspace/grasp analysis is never sent to hardware.

## Hardware bring-up workflow (`v1.1.3` + Stage 4)

The sequence starts with motor-disconnected sensor inspection, then proceeds to N20 connection and calibration/tune.

### Phase 1: Motor-Disconnected Sensor Inspect

1. In the Studio, verify the firmware `v1.1.3` pair and connect to the hub over Web Serial.
2. Keep motors unpowered, select `ARMED`, and keep Motion Locked.
3. Send `CAL ENTER <id> A` or `CAL ENTER <id> B` for the target node.
4. Verify `SENS_A_OK` / `SENS_B_OK`.
5. Observe the 100 ms `@CAL` stream and verify that `bx`, `by`, and `bz` are valid.
6. Do not calibrate with dummy sensor values or arbitrary numbers.
7. Send `CAL EXIT <id>`.
8. Never exit or write a dummy LUT to NVS without success confirmation.

### Phase 2-A: SG90 `0°` Neutral Horn Alignment

> [!WARNING]
> `RAW <id> 0 0` (`N20 ZERO`) sets N20 A/B PWM to `0`. It **does not set, move, or verify the SG90 target or neutral position**, so it must not be used as a neutral-alignment command.

1. Start with N20 motor power disconnected. `STBY` is firmware-controlled and becomes HIGH only when nonzero PWM is output to the N20 axes; do not treat `STBY=LOW` as power disconnection.
2. Drive SG90 through a `PID` or `RAW` mode (`SG90 Ready`) with no failsafe.
3. Send the relative target `sg90_deg = 0`, for example `POS <id> 0 <mcp_deg> <pip_deg>` (in the Studio, set that finger's SG90 value to `0`). This is the physical neutral position.

| Finger | Physical neutral |
| --- | --- |
| F1 | `50°` |
| F2 | `90°` |
| F3 | `90°` |

4. Align the SG90 horn with physical neutral.
5. Send `STOP ALL` and confirm (`@TUNE ... cmd=STOP result=ACK`).
6. Connect N20 power only after confirmation.

### Phase 2-B: 4-Point LUT and tuning

1. Send `CAL ENTER <id> <A|B>` for the target node.
2. Use low-PWM `NUDGE` to verify small motions only.
3. Use inline `DIR` checks to verify motor/sensor signs.
4. Use `CAL JOG` or NUDGE to approach each point slowly.
5. Run `CAL CAP` at the specified angle for each axis:
   - MCP: `0°`, `30°`, `60°`, `90°`
   - PIP: `0°`, `45°`, `90°`, `115°`
6. After capturing all four points, send `CAL SAVE <id> <A|B>`.
7. Confirm `mask=0x0F` and `CAL_OK` in the response.
8. Exit calibration with `CAL EXIT <id>`.
9. Confirm `CAL_OK` from `CAL EXIT`.
10. If needed, send `SGZERO <id> <offset>`, wait for ACK, then send `SAVE <id>`.
11. Finally tune per-axis `PID`, `PWM`, `LIM`, and `STALL`, and send `SAVE` for persistent configuration.

## Project directory structure

```text
robot_hand_studio/
├─ docs/
│  └─ protocol_p1_contract.md
├─ public/
│  └─ assets/
│     ├─ profiles/
│     │  ├─ 3f_human.json
│     │  └─ 3f_sym120.json
│     └─ meshes/
│        ├─ common/
│        │  ├─ base.stl
│        │  ├─ first.stl
│        │  ├─ middle.stl
│        │  └─ end.stl
│        ├─ 3f_human/.gitkeep
│        └─ 3f_sym120/.gitkeep
├─ src/
│  ├─ analysis/
│  │  ├─ graspAnalyzer.ts
│  │  ├─ graspTasks.ts
│  │  ├─ graspWorker.ts
│  │  └─ graspWorkerClient.ts
│  ├─ core/
│  │  ├─ auxSensorStore.ts
│  │  ├─ interpolator.ts
│  │  ├─ kinematics.ts
│  │  ├─ linkage.ts
│  │  ├─ nodeStore.ts
│  │  ├─ poseEngine.ts
│  │  └─ profileSchema.ts
│  ├─ protocol/
│  │  ├─ arbiter.ts
│  │  ├─ parser.ts
│  │  └─ types.ts
│  ├─ transport/
│  │  ├─ mockHand.ts
│  │  ├─ types.ts
│  │  └─ webSerial.ts
│  ├─ ui/
│  │  ├─ AppShell.ts
│  │  ├─ Calibration.ts
│  │  ├─ RealtimeGraph.ts
│  │  ├─ RawCLI.ts
│  │  ├─ LayoutLab.ts
│  │  ├─ hardwareSession.ts
│  │  ├─ uiGating.ts
│  │  └─ ...
│  ├─ viewer/
│  │  ├─ handRig.ts
│  │  ├─ handViewer.ts
│  │  ├─ meshLoader.ts
│  │  └─ statusColors.ts
│  ├─ main.ts
│  └─ style.css
├─ tests/
├─ package.json
└─ README.md
```

`public/assets/meshes/common/` contains the real finger STL meshes `base.stl`, `first.stl`, `middle.stl`, and `end.stl`. Both 3-finger profiles use them; separate palm mesh files remain extensible under the placeholder `3f_human/.gitkeep` and `3f_sym120/.gitkeep` directories.

## Local development

### Requirements

- Node.js and npm
- Chrome or Edge
- HTTPS or `localhost` for the Web Serial API
- Windows PowerShell: use `npm.cmd` if needed

Example:

```powershell
npm.cmd install
npm.cmd run dev
```

### Verified npm scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `vite` | start development server |
| `build` | `tsc --noEmit && vite build` | typecheck and production build |
| `preview` | `vite preview` | preview production build |
| `test` | `vitest run` | run test suite once |
| `test:watch` | `vitest` | run test watch mode |
| `typecheck` | `tsc --noEmit` | run TypeScript typecheck |

In PowerShell, run these as `npm.cmd run dev`, `npm.cmd run typecheck`, `npm.cmd test`, `npm.cmd run build`, or `npm.cmd run preview`.

Local development uses the Mock Hand by default, so the UI and P1 mock behavior can be verified without real Web Serial hardware. Connect real hardware in Chrome/Edge environments that support the browser Web Serial API.

The Mock implementation follows compatibility with `robot_hand_3f v1.1.3` (Protocol P1), and the full npm verification currently passes.
