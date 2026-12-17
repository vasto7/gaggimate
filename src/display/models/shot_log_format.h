#ifndef SHOT_LOG_FORMAT_H
#define SHOT_LOG_FORMAT_H

#include <stdint.h>

// Binary shot log format v1 (no backward compatibility with previous CSV)
// All values little-endian. Floats are IEEE-754 32-bit.
// File extension: .slog
// Layout:
//   Header (v1-v4 = 128 bytes, v5+ = 512 bytes) followed by contiguous sample records.
//   Header fields set at start; sampleCount & durationMs patched at end.
// Per-sample record fields are ALWAYS present in fixed order.
//   elapsedMs(uint32_t), tt(uint16_t), ct(uint16_t), tp(uint16_t), cp(uint16_t), fl(int16_t), tf(int16_t), pf(int16_t),
//   vf(int16_t), v(uint16_t), ev(uint16_t), pr(uint16_t), si(uint16_t), wp(uint16_t), rp(uint16_t),
//   po(uint16_t)
// Values are stored as scaled integers (see comments per field below).
// Sample size: v1-v5 = 26 bytes; v6 = 28 bytes because t is uint32_t;
// v7 = 30 bytes with cumulative water pumped; v8 retains that layout and adds
// source-neutral scale/process flags; v9 = 32 bytes with raw pre-offset pressure;
// v10 = 34 bytes adding the applied offset (TEST BUILD only).
// Legacy hardware-scale v6 used 26 bytes.
// Phase data moved to header transitions in v5.
// Older files may have fewer fields - use fieldsMask to determine layout.

static constexpr uint32_t SHOT_LOG_MAGIC = 0x544F4853; // 'S''H''O''T' little-endian 0x54 0x4F 0x48 0x53
// TEST BUILD: v10 adds the applied offset per sample so the flow-derived model and its cap can be
// checked against the firmware's own behaviour on real shots. Upstream stops at v9.
static constexpr uint8_t SHOT_LOG_VERSION = 10;
static constexpr uint16_t SHOT_LOG_HEADER_SIZE = 512;
static constexpr uint16_t SHOT_LOG_SAMPLE_INTERVAL_MS = 250; // nominal recording interval
static constexpr uint32_t SHOT_LOG_FIELDS_MASK_ALL = 0xFFFF; // 16 fields present
static constexpr uint32_t SHOT_LOG_SAMPLE_SIZE = 34;

// Field bit positions (for future expansion)
static constexpr uint32_t SHOT_LOG_FIELD_T = 0x0001;  // elapsed time (bit 0)
static constexpr uint32_t SHOT_LOG_FIELD_TT = 0x0002; // target temp (bit 1)
static constexpr uint32_t SHOT_LOG_FIELD_CT = 0x0004; // current temp (bit 2)
static constexpr uint32_t SHOT_LOG_FIELD_TP = 0x0008; // target pressure (bit 3)
static constexpr uint32_t SHOT_LOG_FIELD_CP = 0x0010; // current pressure (bit 4)
static constexpr uint32_t SHOT_LOG_FIELD_FL = 0x0020; // pump flow (bit 5)
static constexpr uint32_t SHOT_LOG_FIELD_TF = 0x0040; // target flow (bit 6)
static constexpr uint32_t SHOT_LOG_FIELD_PF = 0x0080; // puck flow (bit 7)
static constexpr uint32_t SHOT_LOG_FIELD_VF = 0x0100; // volumetric flow (bit 8)
static constexpr uint32_t SHOT_LOG_FIELD_V = 0x0200;  // volumetric weight (bit 9)
static constexpr uint32_t SHOT_LOG_FIELD_EV = 0x0400; // estimated weight (bit 10)
static constexpr uint32_t SHOT_LOG_FIELD_PR = 0x0800; // puck resistance (bit 11)
static constexpr uint32_t SHOT_LOG_FIELD_SI = 0x1000; // system info (bit 12)
static constexpr uint32_t SHOT_LOG_FIELD_WP = 0x2000; // cumulative water pumped (bit 13)
static constexpr uint32_t SHOT_LOG_FIELD_RP = 0x4000; // raw pressure, pre-offset (bit 14)
static constexpr uint32_t SHOT_LOG_FIELD_PO = 0x8000; // applied offset (bit 15) — TEST BUILD only
// Bits 16-31 available for future fields

// Phase transition structure for version 5+ headers
// transitionReason was a reserved/padding byte through v5; repurposing it keeps the struct byte-identical,
// so old readers (firmware + web parser) ignore it and old files read back as PHASE_EXIT_REASON_NONE (0).
#pragma pack(push, 1)
struct PhaseTransition {
    uint16_t sampleIndex;     // Sample index when phase changed
    uint8_t phaseNumber;      // Phase number (0-based)
    uint8_t transitionReason; // Why the previous phase ended (PhaseExitReason / PHASE_EXIT_REASON_*; 0 = unknown/legacy)
    char phaseName[25];       // Phase name (24 chars + null terminator)
}; // 29 bytes per transition
#pragma pack(pop)

// Phase exit reason codes stored in PhaseTransition.transitionReason.
// Must stay in sync with enum class PhaseExitReason in models/profile.h.
static constexpr uint8_t PHASE_EXIT_REASON_NONE = 0;              // unknown / legacy shot file
static constexpr uint8_t PHASE_EXIT_REASON_TARGET_VOLUMETRIC = 1; // volumetric target reached
static constexpr uint8_t PHASE_EXIT_REASON_TARGET_PRESSURE = 2;   // pressure target reached
static constexpr uint8_t PHASE_EXIT_REASON_TARGET_FLOW = 3;       // flow target reached
static constexpr uint8_t PHASE_EXIT_REASON_TARGET_PUMPED = 4;     // pumped-water target reached
static constexpr uint8_t PHASE_EXIT_REASON_DURATION = 5;          // phase duration elapsed
static constexpr uint8_t PHASE_EXIT_REASON_SAFETY = 6;            // brew safety timeout
static constexpr uint8_t PHASE_EXIT_REASON_ABORTED = 7;           // shot manually stopped before finishing
static constexpr uint8_t PHASE_EXIT_REASON_HOLD_RELEASED = 8;     // held phase ended on button release (hold-to-flush)
static constexpr uint8_t PHASE_EXIT_REASON_TARGET_RATIO = 9;      // ratio target reached

#pragma pack(push, 1)
struct ShotLogHeader {
    uint32_t magic;          // SHOT_LOG_MAGIC
    uint8_t version;         // = SHOT_LOG_VERSION
    uint8_t reserved0;       // stores sample size (SHOT_LOG_SAMPLE_SIZE) for diagnostics
    uint16_t headerSize;     // = SHOT_LOG_HEADER_SIZE
    uint16_t sampleInterval; // ms (nominal)
    uint16_t reserved1;      // future
    uint32_t fieldsMask;     // bitmask (currently always SHOT_LOG_FIELDS_MASK_ALL)
    uint32_t sampleCount;    // patched at end
    uint32_t durationMs;     // patched at end (last t)
    uint32_t startEpoch;     // epoch seconds
    char profileId[32];      // null-terminated
    char profileName[48];    // null-terminated
    uint16_t finalWeight;    // final beverage weight (g * 10)

    // Version 5+ phase tracking
    PhaseTransition phaseTransitions[12]; // 12 × 29 = 348 bytes
    uint8_t phaseTransitionCount;         // 1 byte

    // Reason the shot itself ended = how the final phase exited (PhaseExitReason / PHASE_EXIT_REASON_*).
    uint8_t finalExitReason; // 1 byte

    // Brew delay (predictive volumetric lead time, ms) the shot ran with, from Settings::getBrewDelay().
    // Carved from the v5 reserved padding; old files have 0 here and old readers ignore it.
    uint16_t brewDelayMs; // 2 bytes

    // Shot settings snapshot (v9). Carved from the v5 reserved padding; old files have zeros
    // here and old readers ignore it. These are the shot-time parameters a reader needs in
    // order to interpret the log without depending on whatever the settings happen to be at
    // export time - the second half of the defect this version addresses.
    uint8_t settingsVersion;            // 1 = this layout; 0 = absent (file predates v9)
    uint8_t pressureOffsetMode;         // 0 = fixed offset
    uint8_t pressureOffsetModelVersion; // how to read the coefficients below
    uint8_t settingsFlags;              // reserved for future booleans
    float pressureOffsetIntercept;      // bar; the offset in force at shot start
    float pressureOffsetSlope;          // bar per g/s; 0 in fixed mode
    // The pump flow model in force, as Settings::getPumpModelCoeffs() parses it. Not derivable
    // from the log, and needed to recover duty as fl / geoFlow(rp); without it, recalibrating
    // the pump silently rewrites the duty column of every shot already recorded.
    // The trailing NaNs distinguish the two modes, exactly as the controller reads them:
    // c[2]/c[3] NaN means two-point flow measurement, where c[0] and c[1] are the flows at
    // 1 bar and 9 bar; four finite values mean a polynomial model.
    float pumpModelCoeffs[4];
    uint32_t firmwareBuildId; // see shotLogBuildId(); `version` above is the FORMAT version

    // TEST BUILD (settingsVersion >= 2): the cap the flow-derived offset is limited to. Appended
    // rather than inserted, so everything above keeps its v9 offsets and a v9 reader is unaffected.
    float pressureOffsetPMax;

    // TEST BUILD (settingsVersion >= 3): which valve calibration was in force. The multipoint
    // model is a curve of up to sixteen (drop, flow) pairs; at 8 bytes a pair as floats, or 4 as
    // scaled 16-bit values, it does not fit the bytes left here, and growing the header would
    // change the on-disk format for every user and break every reader. So the header carries this
    // counter instead, bumped each time the curve is saved: a shot says "curve #7", and if the
    // machine now says #9 you know not to read today's curve as the one that ran. What the
    // firmware actually applied is not in doubt either way - that is the per-sample po, and po
    // plotted against fl reconstructs the curve's shape over the flow range the shot visited.
    // Appended rather than inserted, so every v9/v10 offset above is unmoved.
    uint16_t pressureOffsetCalId;

    // Future expansion - pad to 512 bytes total
    uint8_t reserved_v11[12]; // Manual padding to reach 512 bytes
};
#pragma pack(pop)

// Scaled values:
//   t: actual elapsed milliseconds from shotStart (v6+). In v1-v5 this was a
//      uint16_t sample index converted with sampleInterval.
//   tt / ct: temperature in °C * 10 (0.1 °C resolution)
//   tp / cp: pressure in bar * 10 (0.1 bar resolution)
//   fl / tf / pf / vf: flow in ml/s * 100 (0.01 ml/s resolution)
//   v / ev: weight in g * 10 (0.1 g resolution)
//   pr: puck resistance * 100 (0.01 step, saturates at uint16_t max)
//   si: system info bit-packed (see SYSTEM_INFO_* constants)
//   wp: water pumped * 10 (0.1 ml resolution)
#pragma pack(push, 1)
struct ShotLogSample {
    uint32_t t;  // actual elapsed milliseconds from shotStart
    uint16_t tt; // target temp * 10
    uint16_t ct; // current temp * 10
    uint16_t tp; // target pressure * 10
    uint16_t cp; // current pressure * 10
    int16_t fl;  // current pump flow * 100 (allows small negatives)
    int16_t tf;  // target flow * 100
    int16_t pf;  // puck flow * 100
    int16_t vf;  // active scale weight flow * 100
    uint16_t v;  // active scale weight * 10
    uint16_t ev; // estimated weight * 10
    uint16_t pr; // puck resistance * 100
    uint16_t si; // system info bit-packed
    uint16_t wp; // water pumped * 10
    // The calibrated system pressure as received from the controller board, before the
    // display-frame Pressure Offset is subtracted and before the resulting value is clamped at
    // zero. cp is lossy below the offset; this is not. Captured in the same onPressureRead call
    // as cp, so the pair is simultaneous by construction.
    uint16_t rp; // raw pressure * 10
    // TEST BUILD only. The offset getEffectivePressureOffset() actually returned for this sample,
    // which upstream v9 omits because the header snapshot determines it. Kept here because the cap
    // operates inside the clamped window, where cp is flat and the applied value cannot be checked
    // against anything else. This is ground truth: if it disagrees with the declared model, the
    // model is what is wrong.
    uint16_t po; // applied offset * 10
};
#pragma pack(pop)

static_assert(sizeof(ShotLogHeader) == SHOT_LOG_HEADER_SIZE, "ShotLogHeader size mismatch");
static_assert(sizeof(ShotLogSample) == SHOT_LOG_SAMPLE_SIZE, "ShotLogSample size mismatch");

// Legacy scale v6 and upstream v6 used different timestamp widths. The record
// size written in reserved0 disambiguates those files without rewriting them.
inline bool shotLogHasElapsedTimestamp(const ShotLogHeader &header) {
    return header.version >= 6 && !(header.version == 6 && header.reserved0 == 26 && header.fieldsMask == 0x1FFF);
}

// The sample size is a property of the file, not of the version. fieldsMask already allows a
// file to carry a different set of fields, so trailing fields may be appended without the
// version implying a fixed width; a reader must therefore take the recorded size at face value
// rather than deriving it from a version table. Deriving it meant that appending any field made
// this return 0 and every caller bail, which defeated the extensibility the mask exists for.
// reserved0 == 0 means the size predates being recorded, so fall back to the version's layout.
// A size below that layout cannot be read at all and is still rejected.
// FNV-1a over the firmware version string, so four bytes can identify the build that wrote a
// file. Nothing else in the header does: `version` is the format version, and a stored mode
// byte becomes uninterpretable once that mode's meaning changes between releases.
inline uint32_t shotLogBuildId(const char *version) {
    uint32_t hash = 2166136261u;
    for (const char *c = version; c != nullptr && *c != '\0'; ++c) {
        hash ^= static_cast<uint8_t>(*c);
        hash *= 16777619u;
    }
    return hash;
}

inline uint8_t shotLogSampleSize(const ShotLogHeader &header) {
    const uint8_t base = header.version >= 7 ? 30 : (shotLogHasElapsedTimestamp(header) ? 28 : 26);
    if (header.reserved0 == 0) {
        return base;
    }
    return header.reserved0 >= base ? header.reserved0 : 0;
}

// System info bit definitions for ShotLogSample.si field
static constexpr uint16_t SYSTEM_INFO_SHOT_STARTED_VOLUMETRIC = 0x0001;   // Shot started in volumetric mode
static constexpr uint16_t SYSTEM_INFO_CURRENTLY_VOLUMETRIC = 0x0002;      // Currently in volumetric mode
static constexpr uint16_t SYSTEM_INFO_BLUETOOTH_SCALE_CONNECTED = 0x0004; // Bluetooth scale connected
static constexpr uint16_t SYSTEM_INFO_VOLUMETRIC_AVAILABLE = 0x0008;      // Volumetric available
static constexpr uint16_t SYSTEM_INFO_EXTENDED_RECORDING = 0x0010;        // Extended recording active
static constexpr uint16_t SYSTEM_INFO_PROCESS_IS_BREW = 0x0020;           // Process is MODE_BREW
static constexpr uint16_t SYSTEM_INFO_TARGET_IS_VOLUMETRIC = 0x0040;      // Target is volumetric
static constexpr uint16_t SYSTEM_INFO_PHASE_HAS_VOLUMETRIC = 0x0080;      // Phase has volumetric target
static constexpr uint16_t SYSTEM_INFO_ACTIVE_SCALE_CONNECTED = 0x0100;    // Active hardware/Bluetooth scale is healthy

// Binary shot index format
// File: /h/index.bin
// Layout: ShotIndexHeader followed by contiguous ShotIndexEntry records
// All values little-endian

static constexpr uint32_t SHOT_INDEX_MAGIC = 0x58444953; // 'S''I''D''X' little-endian
static constexpr uint16_t SHOT_INDEX_VERSION = 1;
static constexpr uint16_t SHOT_INDEX_HEADER_SIZE = 32;
static constexpr uint16_t SHOT_INDEX_ENTRY_SIZE = 128;

// Index entry flags
static constexpr uint8_t SHOT_FLAG_COMPLETED = 0x01;
static constexpr uint8_t SHOT_FLAG_DELETED = 0x02;
static constexpr uint8_t SHOT_FLAG_HAS_NOTES = 0x04;

#pragma pack(push, 1)
struct ShotIndexHeader {
    uint32_t magic;       // SHOT_INDEX_MAGIC
    uint16_t version;     // SHOT_INDEX_VERSION
    uint16_t entrySize;   // SHOT_INDEX_ENTRY_SIZE
    uint32_t entryCount;  // Number of entries in file
    uint32_t nextId;      // Next shot ID to use
    uint8_t reserved[16]; // Future expansion
};

struct ShotIndexEntry {
    uint32_t id;          // Shot ID
    uint32_t timestamp;   // Unix timestamp
    uint32_t duration;    // Duration in ms
    uint16_t volume;      // Final weight (g * 10)
    uint8_t rating;       // 0-5 star rating from notes
    uint8_t flags;        // Bit flags (completed, deleted, etc.)
    char profileId[32];   // Profile ID, null-terminated
    char profileName[48]; // Profile name, null-terminated

    // Per-shot aggregates (carved from the former reserved padding, so entry
    // size and index version are unchanged; entries written before these
    // fields existed read back as 0 = not recorded).
    uint16_t avgTemp;     // °C * 10
    uint16_t maxPressure; // bar * 10
    uint16_t avgFlow;     // ml/s * 100

    uint8_t reserved[26]; // Future expansion
};
#pragma pack(pop)

static_assert(sizeof(ShotIndexHeader) == SHOT_INDEX_HEADER_SIZE, "ShotIndexHeader size mismatch");
static_assert(sizeof(ShotIndexEntry) == SHOT_INDEX_ENTRY_SIZE, "ShotIndexEntry size mismatch");

#endif // SHOT_LOG_FORMAT_H
