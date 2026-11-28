# Hardware interoperability test checklist — CP Plus cameras and NVRs

**Status: no physical device has been tested yet.** Every item below is
UNVERIFIED until a row is filled in with a real device, firmware version and
evidence (probe report, screenshot, log). Do not mark compatibility as verified
from emulator or unit-test results.

## Before testing
- [ ] Record model, hardware version and firmware for each device (label + web UI).
- [ ] Enable ONVIF on the device. On CP Plus / Dahua-platform firmware this is
      often **off by default** (typically *Network → Platform/Access Platform → ONVIF*, wording varies).
- [ ] Create a dedicated ONVIF user (operator rights are enough for live; NVR playback may need admin). Note whether the device has a separate ONVIF user list.
- [ ] Set authentication mode if offered (Digest / WS-UsernameToken). Record which modes work.
- [ ] Enable NTP on the device and note its time zone (affects playback times and vendor URLs).
- [ ] UNOview host on the same L2 segment for multicast; macOS: grant Local Network permission.
- [ ] `ffprobe` installed for `--rtsp` checks.

Run the probe for every device and keep the JSON:
```bash
ONVIF_PASSWORD='…' npm run probe -- --url http://<ip>/onvif/device_service --user <user> --rtsp --search-hours 48 --out ./hw-reports
```

## 1. Discovery (WS-Discovery)
| # | Check | Expected | Camera | NVR |
|---|---|---|---|---|
| 1.1 | Device appears in UI discovery (multicast) | listed with name/hardware scopes | | |
| 1.2 | Device appears with *Also probe subnet* only (multicast off) | listed | | |
| 1.3 | Answers `dn:NetworkVideoTransmitter` and/or `tds:Device` probe | record which | | |
| 1.4 | XAddr host equals device IP (or note NAT/second NIC) | | | |
| 1.5 | Scopes: Profile S/G/T advertised? `type/Network_Video_Recorder` on NVR? | record | | |
| 1.6 | Endpoint reference stable across reboot | same `urn:uuid` | | |

## 2. Authentication & identification
| # | Check | Expected | Camera | NVR |
|---|---|---|---|---|
| 2.1 | Add device with correct credentials | 201, status Online | | |
| 2.2 | Wrong password | 422 "device rejected credentials" | | |
| 2.3 | Device clock 10 min off (disable NTP, change time) | still authenticates (clock compensation) | | |
| 2.4 | `GetSystemDateAndTime` works unauthenticated | yes (else note) | | |
| 2.5 | Account lockout after failed attempts? | record threshold | | |
| 2.6 | Password with special characters (`@:/#`) | works | | |
| 2.7 | Manufacturer string → adapter chosen (`dahua-compatible` expected for "CP PLUS") | record string | | |

## 3. Capabilities & media
| # | Check | Expected | Camera | NVR |
|---|---|---|---|---|
| 3.1 | GetServices supported (else GetCapabilities fallback) | record | | |
| 3.2 | Media2 present? Profiles via Media2 parse correctly | | | |
| 3.3 | Profiles: main + sub per channel, correct resolution/codec | | | |
| 3.4 | NVR: one UNOview camera per channel; channel order matches NVR UI | | | |
| 3.5 | NVR channel with no camera connected: behaviour | record | | |
| 3.6 | Stream URI host = device IP (else "rewritten" warning) | | | |
| 3.7 | H.265 main stream: browser playback (WebRTC needs H.264 in most browsers) | record; switch to H.264 or use sub | | |
| 3.8 | PTZ advertised on PTZ models | | | |

## 4. Live view
| # | Check | Expected | Camera | NVR |
|---|---|---|---|---|
| 4.1 | Main stream plays (WebRTC) in Chrome/Edge/Firefox/Safari | record latency (stopwatch overlay) | | |
| 4.2 | Substream plays in 2×2 / 3×3 / 4×4 | | | |
| 4.3 | Two browsers on the same camera → one RTSP session at the device | check device "online users" | | |
| 4.4 | Unplug camera 30 s → tile shows Reconnecting → recovers automatically | | | |
| 4.5 | HLS fallback (block UDP 8189) | plays with higher latency | | |
| 4.6 | Audio track (if enabled on camera) | record | | |
| 4.7 | Device RTSP session limit (open N tiles) | record limit | | |

## 5. Recording search & playback (Profile G) — NVR focus
| # | Check | Expected | Camera (SD card) | NVR |
|---|---|---|---|---|
| 5.1 | Recording/Search/Replay services advertised | record each | | |
| 5.2 | FindRecordings returns one recording per channel? token format? | record | | |
| 5.3 | Recording → channel mapping correct (sourceVideoToken / name) | else set recording token | | |
| 5.4 | FindEvents DataPresence → exact segments match NVR timeline | compare with NVR UI | | |
| 5.5 | GetReplayUri returns rtsp URI | | | |
| 5.6 | Playback starts at the requested time (compare OSD clock) | ± 2 s | | |
| 5.7 | Pause/resume continues from the paused time | | | |
| 5.8 | Seek via timeline click | correct time | | |
| 5.9 | Speed 2×/4× (`Scale`) | record honoured or ignored | | |
| 5.10 | Reverse playback | record | | |
| 5.11 | If ONVIF replay absent/broken: vendor URL fallback (`/cam/playback?...starttime=YYYY_MM_DD_HH_mm_ss`) plays correct local time | record | | |
| 5.12 | Concurrent playback sessions limit | record | | |
| 5.13 | Device time zone ≠ server time zone: segments and OSD agree | | | |

## 5b. Recorders without ONVIF (CP Plus/Dahua API, Hikvision ISAPI)
Add with *Connect using: CP Plus / Dahua NVR or DVR* (or Hikvision). Check web (HTTP) and RTSP ports in the recorder's network settings.
| # | Check | Expected | DVR/XVR | NVR |
|---|---|---|---|---|
| 5b.1 | Device identified (model, serial), kind DVR/NVR, channel count correct | | | |
| 5b.2 | Live main/sub on every connected channel (`/cam/realmonitor?channel=N&subtype=0/1`, Hikvision `/Streaming/Channels/N01`) | | | |
| 5b.3 | Recording search matches the recorder's own timeline for a channel (times, gaps) | | | |
| 5b.4 | Playback starts at the clicked time (compare OSD clock); device time zone ≠ server time zone | ± 2 s | | |
| 5b.5 | Unplug the recorder's network for 30 s during playback → resumes near the same time, not the start | | | |
| 5b.6 | Hikvision: are search/playback times UTC or local on this firmware? | record | | |
| 5b.7 | Wrong RTSP port → tile explains the error; fixing it in *Connection settings* recovers | | | |

## 5c. Continuous operation (run overnight)
| # | Check | Expected | Result |
|---|---|---|---|
| 5c.1 | 4×4 wall runs 12+ h without sign-out or frozen tiles | | |
| 5c.2 | Power-cycle a camera → tile recovers by itself; device shows Offline then Online within ~1 min | | |
| 5c.3 | Restart the MediaMTX container → tiles recover without restarting the server | | |
| 5c.4 | Wrong password on a device: status *Sign-in rejected*, no repeated login attempts (check device log) | | |

## 6. Remote (edge agent)
| # | Check | Expected | Result |
|---|---|---|---|
| 6.1 | Edge agent connects outbound; site shows Online | | |
| 6.2 | Discovery from central runs at the edge | | |
| 6.3 | Live view through VPN | | |
| 6.4 | Playback through VPN | | |
| 6.5 | Cut WAN 1 min → agent reconnects, live recovers | | |

## Known risks to watch on CP Plus / Dahua platforms
* ONVIF disabled by default; separate ONVIF user lists on some firmware.
* WS-Security only vs HTTP Digest only, depending on firmware.
* Media2 implementations reported as incomplete on some models → Media1 fallback is automatic.
* Replay URIs may require the `Range: clock=` header (handled by the proxy) or may ignore it.
* Vendor playback URLs use device-local time; UNOview derives the zone from `GetSystemDateAndTime`.
* H.265 main streams are not decodable by most browsers over WebRTC.

## Results log
| Date | Tester | Device / model | Firmware | Report file | Sections passed | Issues |
|---|---|---|---|---|---|---|
| | | | | | | |
