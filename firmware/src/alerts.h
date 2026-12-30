#pragma once

namespace Alerts {
uint32_t updates;
enum AgentId { Claude, Codex };
enum State : uint8_t { Working = 0, NeedsInput = 2, Done = 3, Idle = 4, Stopped = 5, Failed = 6 };

struct Status {
  uint8_t key[8], state;
  bool question;
  uint8_t macPrompt;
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
      bool freshPrompt = row.macPrompt != 0;

      for (int j = 0; j < count; j++) {
        const Status& last = previous[j];

        if (memcmp(last.key, row.key, sizeof(last.key))) {
          continue;
        }

        // A delayed Mac hint can wake the display without a second waiting tone
        freshPrompt = freshPrompt && last.macPrompt != row.macPrompt;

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

      if (freshPrompt) {
        notify = true;
      }
    }

    pendingQuestions = Settings::level(Settings::ApprovalVolume) &&
      strcmp(Settings::sounds.at(AlertSounds::Question), "-") ? nextQuestions : 0;
    questionReady = pendingQuestions != 0;

    if (notify) {
      updates++;
    }

    count = agent.count;

    for (int i = 0; i < count; i++) {
      memcpy(previous[i].key, agent.rows[i].key, sizeof(previous[i].key));
      previous[i].state = agent.rows[i].state;
      previous[i].question = agent.rows[i].question;
      previous[i].macPrompt = agent.rows[i].macPrompt;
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

struct ApprovalAlert : AlertSounds::Queue {
  enum Sound : uint32_t { Deferred = 1, Queued, Muted, Failed };

  void report(Sound sound) {
    approvalReceipt.store(token ? token | (sound << 28) : 0);
  }

  void observe(uint8_t total, uint8_t sequence, uint32_t alert) {
    const auto row = Queue::observe(total, sequence, alert, !approvalReceipt.load(), millis());

    if (!count || count > 16) {
      approvalReceipt.store(0);

      return;
    }

    if (row == AlertSounds::None) {
      return;
    }

    if (fresh) {
      updates++;
    }

    if (!Settings::level(Settings::ApprovalVolume) || !strcmp(Settings::sounds.at(row), "-")) {
      finish(false, millis());
      report(Muted);
    } else {
      report(Deferred);
    }
  }
} approvals;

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

      SoundMenu::notice = SoundMenu::catalog.count ? "" : "Built-in sounds only   R scan";

      if (SoundLibrary::installPack && current && *SoundPack::notice()) {
        SoundMenu::notice = SoundPack::notice();
      }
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
        SoundMenu::notice = "Built-in only   SD unavailable";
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
      SoundMenu::notice = "Built-in only   SD unavailable";
    }
  }

  return true;
}

void update(bool online, bool quiet) {
  static int16_t samples[AlertSounds::maxSamples];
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

    if (!alertsEnabled || !strcmp(Settings::sounds.at(AlertSounds::Question), "-")) {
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

  if (approvals.pending != AlertSounds::None &&
      (!alertsEnabled || !strcmp(Settings::sounds.at(approvals.pending), "-"))) {
    approvals.finish(false, millis());
    approvals.report(ApprovalAlert::Muted);
  }

  const auto alert = online ? AlertSounds::nextAlert(approvals.pending,
    watches[Claude].questionReady || watches[Codex].questionReady) : AlertSounds::None;
  const bool urgent = alert != AlertSounds::None;
  const bool test = !urgent && Settings::preview >= 0;

  if (quiet || (!urgent && !test && !watches[Claude].pending && !watches[Codex].pending)) {
    prepare(nullptr, audio);

    return;
  }

  const AgentId id = watches[Codex].pending ? Codex : Claude;
  const auto mask = watches[id].pending;
  const int kind = (mask & (1 << SoundFiles::Error)) ? SoundFiles::Error :
    (mask & (1 << SoundFiles::Attention)) ? SoundFiles::Attention : SoundFiles::Completion;
  const int row = urgent ? int(alert) : test ? Settings::preview : id * 3 + kind;
  const char* file = (test ? Settings::soundDraft : Settings::sounds).at(row);
  const int builtIn = SoundLibrary::index(file);
  const auto channel = Settings::channel(row);
  const auto volume = Settings::level(channel);
  const bool off = !volume || !strcmp(file, "-");

  if (!off && !prepare(builtIn < 0 ? file : nullptr, audio)) {
    return;
  }

  if (urgent) {
    Settings::preview = -1;
  } else if (test) {
    Settings::preview = -1;
    SoundMenu::notice = off ? "Sound off" :
      builtIn < 0 && *file && !audio.samples ? "WAV unavailable   Using default" : "";
  } else {
    watches[id].pending = 0;
  }

  if (off) {
    return;
  }

  const auto* sound = builtIn < 0 ? nullptr : &SoundLibrary::bank[builtIn];
  const int count = sound ? sound->length : audio.samples ? audio.length : AlertSounds::render(row, samples);
  const int16_t* pcm = sound ? sound->samples : audio.samples ? audio.samples.get() : samples;
  speaker.setVolume(volume);

  const bool sent = speaker.playRaw(pcm, count, audio.samples ? audio.rate : AlertSounds::sampleRate);

  if (alert == AlertSounds::Approval || alert == AlertSounds::Reminder) {
    approvals.finish(!sent, millis());
    approvals.report(sent ? ApprovalAlert::Queued : ApprovalAlert::Failed);
  }

  if (alert == AlertSounds::Question) {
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
