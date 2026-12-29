#pragma once

#include <cmath>

namespace Alerts {
uint32_t updates;
enum AgentId { Claude, Codex };
enum State : uint8_t { Working = 0, NeedsInput = 2, Done = 3, Idle = 4, Stopped = 5, Failed = 6 };

struct Status {
  uint8_t key[8], state;
  bool question;
};

struct Watch {
  Status previous[20];
  int count;
  uint8_t pending;
  uint32_t pendingQuestions;
  bool unavailable, questionReady;

  void observe(AgentId id, const Agent& agent, bool continuous) {
    continuous = continuous && !unavailable;
    unavailable = agent.unavailable;

    if (!continuous || !agent.count) {
      pending = 0;
    }

    if (unavailable) {
      questionReady = false;

      return;
    }

    // Count new events even if a previous tone is waiting for the microphone
    bool notify = false;
    uint32_t nextQuestions = 0;

    for (int i = 0; i < agent.count; i++) {
      const Row& row = agent.rows[i];
      bool freshQuestion = row.question;

      for (int j = 0; j < count; j++) {
        const Status& last = previous[j];

        if (memcmp(last.key, row.key, sizeof(last.key))) {
          continue;
        }

        // Carry only unanswered alerts across reordering and reconnects
        if (row.question && last.question) {
          freshQuestion = false;

          if (pendingQuestions & (1u << j)) {
            nextQuestions |= 1u << i;
          }
        }

        if (!continuous) {
          break;
        }

        // Idle on Codex also means that no turn data is available
        const bool finished = row.state == Done || (id == Claude && row.state == Idle);

        if (last.state != NeedsInput && row.state == NeedsInput) {
          NoticeLog::record(id, NoticeLog::Input, row);

          if (id == Claude && !row.question) {
            enqueue(id, SoundFiles::Attention);
          }

          notify = true;
        } else if (last.state == Working && finished) {
          NoticeLog::record(id, NoticeLog::Finished, row);
          enqueue(id, SoundFiles::Completion);
          notify = true;
        } else if (last.state != Failed && row.state == Failed) {
          NoticeLog::record(id, NoticeLog::Failure, row);
          enqueue(id, SoundFiles::Error);
        } else if (id == Codex && last.state == Working && row.state == Stopped) {
          enqueue(id, SoundFiles::Attention);
        }

        break;
      }

      if (freshQuestion) {
        nextQuestions |= 1u << i;
        notify = true;
      }
    }

    pendingQuestions = Settings::level(Settings::ApprovalVolume) ? nextQuestions : 0;
    questionReady = pendingQuestions != 0;

    if (notify) {
      updates++;
    }

    count = agent.count;

    for (int i = 0; i < count; i++) {
      memcpy(previous[i].key, agent.rows[i].key, sizeof(previous[i].key));
      previous[i].state = agent.rows[i].state;
      previous[i].question = agent.rows[i].question;
    }
  }

  void enqueue(AgentId id, SoundFiles::Event kind) {
    if (Settings::volume(id) && strcmp(Settings::sounds.names[id][kind], "-")) {
      pending |= 1 << kind;
    }
  }
} watches[2];

void observe(const Agent (&sessions)[2], bool continuous) {
  for (AgentId id : {Claude, Codex}) {
    watches[id].observe(id, sessions[id], continuous);
  }
}

// A new generation can replace an answered request without changing the count
struct ApprovalAlert {
  enum Sound : uint32_t { Deferred = 1, Queued, Muted, Failed };
  uint8_t count = 255, generation = 0;
  uint32_t last = 0, token = 0, revision = 0;
  bool pending = false, retry = false;

  void report(Sound sound) {
    approvalReceipt.store(token ? token | (sound << 28) : 0);
  }

  void observe(uint8_t total, uint8_t sequence, uint32_t alert) {
    const uint32_t next = alert & 0x0fffffffu;
    const bool resend = alert & 0x10000000u;
    const bool fresh = !count || count > 16 || generation != sequence || total > count || next != token;

    if (total != count || generation != sequence || next != token) {
      revision++;
    }

    count = total;
    generation = sequence;
    token = next;

    if (!count || count > 16) {
      pending = false;
      retry = false;
      approvalReceipt.store(0);

      return;
    }

    if (fresh) {
      updates++;
    }

    // Only a new status packet can schedule a reminder for a still-open queue
    const uint32_t now = millis();

    // A missed return packet should repeat the receipt, never a queued tone
    if (fresh || retry || (resend && !approvalReceipt.load()) || now - last >= 60000u) {
      pending = Settings::level(Settings::ApprovalVolume) != 0;
      report(pending ? Deferred : Muted);
      retry = false;
      last = now;
    }
  }
} approvals;

constexpr int sampleRate = 12000;
constexpr int samplesPerMs = sampleRate / 1000;
constexpr int pulse = 55 * samplesPerMs;
constexpr int gap = 65 * samplesPerMs;
constexpr int maxSamples = 3 * pulse + 2 * gap;

int render(AgentId id, int16_t* samples, bool approval = false) {
  const bool claude = id == Claude;
  const int length = approval || claude ? pulse : 100 * samplesPerMs;
  const int repeats = approval ? 3 : claude ? 2 : 1;
  const float step = 6.2831853f * (approval ? 1680 : claude ? 840 : 1320) / sampleRate;
  const float amplitude = claude ? 13000 : 26000;
  constexpr int fade = 8 * samplesPerMs;

  for (int i = 0; i < length; i++) {
    const int edge = min(i, length - 1 - i);
    samples[i] = int16_t(amplitude * min(edge, fade) / fade * sinf(step * i));
  }

  int count = length;

  for (int i = 1; i < repeats; i++) {
    memset(samples + count, 0, gap * sizeof(*samples));
    memcpy(samples + count + gap, samples, length * sizeof(*samples));
    count += gap + length;
  }

  return count;
}

bool prepare(const char* file, SoundFiles::Clip& audio) {
  using namespace SoundFiles;
  const auto card = NoticeLog::state.load();
  const bool ready = card == NoticeLog::Ready;
  const Job state = job.load();
  const bool timedOut = millis() - started > 1500;
  const bool current = ready && mount == NoticeLog::mountId.load() && !timedOut;

  if (state == SoundFiles::Done) {
    const bool match = file && *file && !strcmp(requested, file);

    if (!*requested && SoundMenu::active && !SoundMenu::rescan) {
      if (ok && current) {
        SoundMenu::catalog = listing;
      }

      SoundMenu::notice = SoundMenu::catalog.count ? "" : "No WAV in /ADSOUNDS   R scan";
    } else if (match && ok && current) {
      audio = std::move(clip);
    }

    clip.samples.reset();
    job.store(SoundFiles::Idle);

    if (match) {
      return true;
    }
  } else if (state != SoundFiles::Idle) {
    if (!current) {
      Job queued = Queued;
      job.compare_exchange_strong(queued, SoundFiles::Idle);

      if (!*requested && SoundMenu::active) {
        SoundMenu::notice = "Card unavailable   R scan";
      }
    }

    return !current || !file || !*file;
  }

  if (file && *file && ready) {
    submit(file);

    return false;
  }

  if (SoundMenu::rescan && card != NoticeLog::Loading) {
    SoundMenu::rescan = false;

    if (ready) {
      submit("");
    } else {
      SoundMenu::notice = "Card unavailable   R scan";
    }
  }

  return true;
}

void update(bool online, bool quiet) {
  static int16_t samples[maxSamples];
  static SoundFiles::Clip audio;
  static uint32_t started;
  static bool playing;
  static Settings::Field owner;
  auto& speaker = M5Cardputer.Speaker;
  const bool alertsEnabled = Settings::level(Settings::ApprovalVolume) != 0;

  for (AgentId id : {Claude, Codex}) {
    if (!online || !Settings::volume(id)) {
      watches[id].pending = 0;
    }

    if (!alertsEnabled) {
      watches[id].pendingQuestions = 0;
      watches[id].questionReady = false;
    }
  }

  // Recording ends the speaker before taking ownership of the codec
  if (M5Cardputer.Mic.isRunning()) {
    playing = false;
    audio.samples.reset();

    return;
  }

  if (playing) {
    if (Settings::level(owner) && !quiet && (millis() - started < 350 || speaker.isPlaying())) {
      return;
    }

    speaker.end();
    playing = false;
    audio.samples.reset();
  }

  if (!alertsEnabled && approvals.pending) {
    approvals.pending = false;
    approvals.report(ApprovalAlert::Muted);
  }

  const bool approval = online && approvals.pending;
  const bool question = online && (watches[Claude].questionReady || watches[Codex].questionReady);
  const bool urgent = approval || question;
  const bool test = !urgent && Settings::preview >= 0;
  const bool approvalTone = urgent || Settings::preview == Settings::approvalPreview;

  if (quiet || (!urgent && !test && !watches[Claude].pending && !watches[Codex].pending)) {
    prepare(nullptr, audio);

    return;
  }

  const AgentId queued = watches[Codex].pending ? Codex : Claude;
  const AgentId id = approvalTone ? Claude : test ? AgentId(Settings::preview / 3) : queued;
  const auto mask = watches[id].pending;
  const int kind = test ? Settings::preview % 3 : (mask & (1 << SoundFiles::Error)) ? SoundFiles::Error :
    (mask & (1 << SoundFiles::Attention)) ? SoundFiles::Attention : SoundFiles::Completion;
  const char* file = approvalTone ? "" : (test ? Settings::soundDraft : Settings::sounds).names[id][kind];
  const auto channel = approvalTone ? Settings::ApprovalVolume :
    id == Claude ? Settings::ClaudeVolume : Settings::CodexVolume;
  const auto volume = Settings::level(channel);
  const bool off = !volume || !strcmp(file, "-");

  if (!approvalTone && !off && !prepare(file, audio)) {
    return;
  }

  if (test || Settings::preview == Settings::approvalPreview) {
    Settings::preview = -1;
    SoundMenu::notice = off ? "Sound off" : *file && !audio.samples ? "WAV unavailable   Using default" : "";
  } else if (!urgent) {
    watches[id].pending = 0;
  }

  if (off) {
    return;
  }

  const int count = audio.samples ? audio.length : render(id, samples, approvalTone);
  speaker.setVolume(volume);

  const bool sent = speaker.playRaw(audio.samples ? audio.samples.get() : samples, count,
                                    audio.samples ? audio.rate : sampleRate);

  if (approval) {
    approvals.pending = false;
    approvals.retry = !sent;
    approvals.report(sent ? ApprovalAlert::Queued : ApprovalAlert::Failed);
    approvals.last = millis();
  }

  if (question) {
    for (auto& watch : watches) {
      if (watch.questionReady && sent) {
        watch.pendingQuestions = 0;
      }

      // Retry a failed playback only after the next status confirms the question
      watch.questionReady = false;
    }
  }

  if (sent) {
    owner = channel;
    started = millis();
    playing = true;
  } else {
    speaker.end();
    audio.samples.reset();
  }
}
}
