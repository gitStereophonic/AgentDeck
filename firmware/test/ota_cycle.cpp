#include <cassert>
#include <initializer_list>
#include <cstring>
#include "../src/ota_cycle.h"

using namespace Ota::Cycle;
using Ota::BootHealth;

struct Trial {
  Plan plan;
  Snapshot now;

  explicit Trial(Image original = Image::Utility) {
    plan.originalA = original;
    plan.size = 0x180000;
    plan.verified = true;
    now.layoutMatches = true;
    now.running = now.boot = Slot::B;
    now.state = State::Valid;
    now.health = BootHealth::Passed;
    now.a = original;
    now.b = Image::Previous;
    now.copy = original == Image::Utility ? Copy::Verified : Copy::Missing;
  }

  void expect(Action action) const {
    const auto decision = next(plan, now);
    assert(decision.action == action);
    assert(decision.intent == plan.stage);
  }

  void advance(Action action, Stage stage) {
    const auto decision = next(plan, now);
    assert(decision.action == action && decision.intent == stage);
    plan.stage = stage;
  }

  void writeA() {
    advance(Action::WriteA, Stage::WritingA);
    now.a = Image::Unknown;
    expect(Action::Block);
    now.a = Image::Candidate;
    advance(Action::BootA, Stage::TestingA);
    expect(Action::Block);
  }

  void trialBoot(Slot slot) {
    now.boot = slot;
    expect(Action::Block);
    now.running = slot;
    now.state = State::Pending;
    now.inactive = State::Valid;
    now.health = BootHealth::Mac;
    expect(Action::WaitHealth);
    now.health = BootHealth::Blocked;
    expect(Action::Block);
    now.health = BootHealth::Starting;
    expect(Action::WaitHealth);

    BootHealth health;

    for (uint32_t ms = 0; ms <= BootHealth::duration; ms += 1000) {
      health.sample(ms, true, true, true, true, true, ms);
      now.health = health.phase;
      expect(ms < BootHealth::duration ? Action::WaitHealth : Action::ConfirmRunning);
    }

    now.inactive = State::Unknown;
    expect(Action::Block);
    now.inactive = State::Valid;
    now.health = BootHealth::Passed;
    expect(Action::Block);
    now.state = State::Valid;
  }

  void copyB() {
    advance(Action::CopyToB, Stage::WritingB);
    now.b = Image::Unknown;
    expect(Action::Block);
    now.b = Image::Candidate;
    advance(Action::BootB, Stage::TestingB);
    expect(Action::Block);
  }
};

// The first cycle-capable release can already be running in A after a legacy OTA
void bootstrap() {
  Trial run(Image::Reserve);
  run.plan.stage = Stage::TestingA;
  run.now.a = Image::Candidate;
  run.now.running = run.now.boot = Slot::A;
  run.now.inactive = State::Valid;
  run.now.state = State::Unknown;
  run.expect(Action::Block);
  run.now.state = State::Valid;
  run.now.b = Image::Unknown;
  run.expect(Action::Block);
  run.now.b = Image::Previous;
  run.copyB();
  run.trialBoot(Slot::B);
  run.expect(Action::Complete);
}

void legacyBootstrap() {
  assert(legacySequence(4, 9, 7));
  assert(legacySequence(3, 7, 6));
  assert(!legacySequence(0, 9, 7));
  assert(!legacySequence(4, 5, 7));
  assert(!legacySequence(4, 13, 7));
  assert(!legacySequence(4, 8, 6));
  assert(!legacySequence(4, 9, 0));
  assert(!legacySequence(4, 1, UINT32_MAX));

  Trial run(Image::Reserve);
  run.plan.stage = Stage::TestingA;
  run.now.a = Image::Candidate;
  run.now.running = run.now.boot = Slot::A;
  run.now.inactive = State::Undefined;
  run.expect(Action::Block);
  run.plan.legacyB = true;

  for (State inactive : {State::Unknown, State::Rejected, State::Pending, State::Valid}) {
    run.now.inactive = inactive;
    run.expect(Action::Block);
  }

  run.now.inactive = State::Undefined;
  run.now.state = State::Pending;
  run.now.health = BootHealth::Ready;
  run.expect(Action::Block);
  run.now.state = State::Valid;
  run.expect(Action::WaitHealth);
  run.now.health = BootHealth::Passed;
  run.now.b = Image::Unknown;
  run.expect(Action::Block);
  run.now.b = Image::Previous;
  run.plan.originalA = Image::Utility;
  run.expect(Action::Block);
  run.plan.originalA = Image::Reserve;
  run.advance(Action::CopyToB, Stage::WritingB);
  run.now.retry = true;
  run.now.b = Image::Empty;
  run.expect(Action::CopyToB);
  run.now.inactive = State::Unknown;
  run.expect(Action::Block);
  run.now.inactive = State::Undefined;
  run.now.b = Image::Candidate;
  run.advance(Action::BootB, Stage::TestingB);
  run.expect(Action::BootB);
  run.now.inactive = State::Rejected;
  run.expect(Action::KeepA);
  run.now.retry = false;
  run.now.inactive = State::Undefined;
  run.trialBoot(Slot::B);
  run.expect(Action::Complete);
  run.now.inactive = State::Undefined;
  run.expect(Action::Block);
}

void update() {
  Trial run;
  run.writeA();
  run.trialBoot(Slot::A);
  run.now.copy = Copy::Missing;
  run.expect(Action::WaitCard);
  run.now.copy = Copy::Changed;
  run.expect(Action::Block);
  run.now.copy = Copy::Verified;
  run.copyB();
  run.now.copy = Copy::Missing;
  run.trialBoot(Slot::B);
  run.expect(Action::WaitCard);
  run.now.copy = Copy::Changed;
  run.expect(Action::Block);
  run.now.copy = Copy::Verified;
  run.advance(Action::RestoreUtility, Stage::Restoring);
  run.expect(Action::Block);
  run.now.a = Image::Unknown;
  run.expect(Action::Block);
  run.now.a = Image::Utility;
  run.expect(Action::Complete);

  for (Image image : {Image::Reserve, Image::Empty}) {
    Trial withoutCard(image);
    withoutCard.writeA();
    withoutCard.trialBoot(Slot::A);
    withoutCard.copyB();
    withoutCard.trialBoot(Slot::B);
    withoutCard.expect(Action::Complete);
  }
}

void rollback() {
  Trial failedA;
  failedA.writeA();
  failedA.now.inactive = State::Rejected;
  failedA.now.copy = Copy::Missing;
  failedA.expect(Action::WaitCard);
  failedA.now.copy = Copy::Verified;
  failedA.advance(Action::RestoreUtility, Stage::Reverting);
  failedA.now.a = Image::Utility;
  failedA.expect(Action::RolledBack);

  Trial empty(Image::Empty);
  empty.writeA();
  empty.now.inactive = State::Rejected;
  empty.expect(Action::RolledBack);

  Trial failedB;
  failedB.writeA();
  failedB.trialBoot(Slot::A);
  failedB.copyB();
  failedB.now.inactive = State::Rejected;
  failedB.expect(Action::KeepA);
  failedB.now.b = Image::Unknown;
  failedB.expect(Action::Block);
}

void interruption() {
  Trial boot;
  boot.writeA();
  boot.now.inactive = State::Valid;
  boot.expect(Action::Block);
  boot.now.retry = true;
  boot.expect(Action::BootA);
  boot.now.inactive = State::Unknown;
  boot.expect(Action::Block);
  boot.now.retry = false;
  boot.trialBoot(Slot::A);
  boot.copyB();
  boot.now.retry = true;
  boot.expect(Action::BootB);
  boot.now.inactive = State::Rejected;
  boot.expect(Action::KeepA);

  Trial run;
  run.advance(Action::WriteA, Stage::WritingA);
  run.expect(Action::RolledBack);
  run.now.a = Image::Empty;
  run.now.copy = Copy::Missing;
  run.expect(Action::WaitCard);
  run.now.copy = Copy::Verified;
  run.advance(Action::RestoreUtility, Stage::Reverting);
  run.expect(Action::Block);
  run.now.retry = true;
  run.expect(Action::RestoreUtility);
  run.now.a = Image::Unknown;
  run.expect(Action::Block);

  Trial duringB;
  duringB.writeA();
  duringB.trialBoot(Slot::A);
  duringB.advance(Action::CopyToB, Stage::WritingB);
  duringB.now.b = Image::Empty;
  duringB.expect(Action::Block);
  duringB.now.retry = true;
  duringB.expect(Action::CopyToB);
  duringB.now.b = Image::Unknown;
  duringB.expect(Action::Block);

  Trial restoring;
  restoring.writeA();
  restoring.trialBoot(Slot::A);
  restoring.copyB();
  restoring.trialBoot(Slot::B);
  restoring.advance(Action::RestoreUtility, Stage::Restoring);
  restoring.now.a = Image::Empty;
  restoring.expect(Action::Block);
  restoring.now.retry = true;
  restoring.expect(Action::RestoreUtility);
  restoring.now.copy = Copy::Changed;
  restoring.expect(Action::Block);
}

void preflight() {
  Trial run;
  run.now.copy = Copy::Missing;
  run.expect(Action::WaitCard);
  run.now.copy = Copy::Changed;
  run.expect(Action::Block);
  run.now.copy = Copy::Verified;
  run.now.a = Image::Reserve;
  run.expect(Action::Block);
  run.now.a = Image::Utility;

  for (uint32_t size : {0u, 65520u, 65537u, 0x180010u, UINT32_MAX}) {
    run.plan.size = size;
    run.expect(Action::Block);
  }

  run.plan.size = 65536;
  run.advance(Action::WriteA, Stage::WritingA);

  for (Image image : {Image::Unknown, Image::Previous, Image::Candidate}) {
    Trial invalid(image);
    invalid.expect(Action::Block);
  }
}

void checkGuards(Trial run) {
  auto& now = run.now;
  const auto action = next(run.plan, now).action;
  run.plan.verified = false;
  run.expect(Action::Block);
  run.plan.verified = true;
  now.layoutMatches = false;
  run.expect(Action::Block);
  now.layoutMatches = true;
  now.state = State::Unknown;
  run.expect(Action::Block);
  now.state = State::Valid;
  now.health = BootHealth::Failed;
  run.expect(Action::Block);
  now.health = BootHealth::Passed;
  now.boot = Slot::Unknown;
  run.expect(Action::Block);
  now.boot = now.running;

  if (action == Action::WriteA || action == Action::RestoreUtility) {
    assert(now.running == Slot::B && now.b != Image::Unknown);
  }

  if (action == Action::CopyToB) {
    assert(now.running == Slot::A && now.a == Image::Candidate && now.b == Image::Previous);
  }

  now.state = State::Pending;
  now.health = BootHealth::Ready;
  const auto pending = next(run.plan, now).action;
  assert(pending == Action::Block || pending == Action::ConfirmRunning);

  if (pending == Action::ConfirmRunning) {
    assert(now.inactive == State::Valid && now.a == Image::Candidate);

    if (now.running == Slot::A) {
      assert(run.plan.stage == Stage::TestingA && now.b == Image::Previous);
    } else {
      assert(run.plan.stage == Stage::TestingB && now.b == Image::Candidate);
    }
  }
}

void invariantChecks(Stage stage) {
  Trial run;
  run.plan.stage = stage;

  for (auto slot : {Slot::A, Slot::B}) {
    run.now.boot = run.now.running = slot;

    for (auto a : {Image::Candidate, Image::Utility, Image::Unknown}) {
      run.now.a = a;

      for (auto b : {Image::Previous, Image::Candidate, Image::Unknown}) {
        run.now.b = b;

        for (auto inactive : {State::Unknown, State::Valid, State::Rejected, State::Undefined}) {
          run.now.inactive = inactive;
          checkGuards(run);
          Trial legacy = run;
          legacy.plan.originalA = Image::Reserve;
          legacy.plan.legacyB = true;
          checkGuards(legacy);
        }
      }
    }
  }
}

void resumePreview() {
  for (auto action : {Action::BootA, Action::CopyToB, Action::BootB, Action::RestoreUtility,
                      Action::Complete, Action::RolledBack}) {
    const ResumePreview choice = {3, action};
    assert(choice.operation() && std::strlen(choice.operation()) <= 38);
    assert(choice.matches(3, action));
    assert(!choice.matches(4, action));
    assert(!choice.matches(3, action == Action::BootB ? Action::BootA : Action::BootB));
  }

  for (auto action : {Action::Block, Action::WaitHealth, Action::ConfirmRunning, Action::WaitCard,
                      Action::WriteA, Action::KeepA}) {
    const ResumePreview blocked = {3, action};
    assert(!blocked.operation() && !blocked.matches(3, action));
  }

  const ResumePreview missing = {0, Action::CopyToB};
  assert(!missing.matches(0, Action::CopyToB));
}

int main() {
  resumePreview();
  preflight();
  bootstrap();
  legacyBootstrap();
  update();
  rollback();
  interruption();

  for (auto stage : {Stage::Start, Stage::WritingA, Stage::TestingA, Stage::WritingB,
                     Stage::TestingB, Stage::Restoring, Stage::Reverting}) {
    invariantChecks(stage);
  }
}
