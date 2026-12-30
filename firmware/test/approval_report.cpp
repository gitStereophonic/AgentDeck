#include <cassert>
#include "../src/approval_report.h"

using namespace Reviews;

int main() {
  uint8_t data[4 + historyLimit * reportSize] = {31, 4, 0, 0};
  assert(Report::valid(data, 4, true));
  assert(Report::valid(data, 4, false));
  assert(!Report::valid(nullptr, 4, true));
  assert(!Report::valid(data, 3, true));
  auto* item = data + 4;
  const int size = 4 + reportSize;
  data[1] = size;
  data[3] = 1;
  item[0] = focusedAction;
  item[1] = 1;
  item[3] = 7;
  item[4] = 0x80;
  item[7] = 0x42;
  item[8] = 1;
  item[11] = 0x60;
  item[12] = 2;
  item[15] = 0x60;
  item[16] = 3;
  item[19] = 0x60;
  item[20] = 0xd4;
  item[21] = 0xfe;
  memset(item + 22, 193, 32);
  assert(Report::valid(data, size, false));
  const auto row = Report::read(item);
  assert(row.alerted() && row.previewed() && row.acknowledged());
  assert(row.ref == 0x80000042 && row.offset == -300);
  assert(row.created == 0x60000001 && row.received == 0x60000002 && row.updated == 0x60000003);
  assert(strlen(row.session) == 32 && uint8_t(row.session[31]) == 193);

  auto invalid = [&](int index, uint8_t value) {
    const auto original = data[index];
    data[index] = value;
    assert(!Report::valid(data, size, false));
    data[index] = original;
  };
  invalid(0, 27);
  invalid(1, size - 1);
  invalid(3, 0);
  invalid(4, 0);
  item[0] = scratchAction;
  assert(Report::valid(data, size, true));
  assert(Report::read(item).action == scratchAction);
  item[0] = toolAction;
  assert(Report::valid(data, size, true));
  assert(Report::read(item).action == toolAction);
  invalid(4, toolAction + 1);
  invalid(5, 11);
  invalid(5, 3);
  invalid(7, 8);
  invalid(7, 5);
  invalid(7, 3);
  invalid(25, 4);
  invalid(26, 10);
  invalid(26, 194);

  for (int status = 0; status <= 10; status++) {
    item[0] = status == 3 ? 5 : 1;
    item[1] = status;
    assert(Report::valid(data, size, false));
  }

  memset(item + 12, 0, 4);
  item[3] = 3;
  item[1] = 9;
  item[2] = 1;
  assert(Report::valid(data, size, true));
  assert(!Report::read(item).acknowledged());
  invalid(5, 1);
  invalid(5, 2);
  assert(!strcmp(reportReason(1), "ADV disconnected"));
  assert(!strcmp(reportReason(30), "Unresolved merge"));
  assert(!strcmp(reportReason(31), "Scratch in use"));
  assert(!strcmp(reportReason(42), "Source unavailable"));
  assert(!strcmp(reportReason(255), "Check Mac for details"));

  for (int i = 1; i < historyLimit; i++) {
    memcpy(item + i * reportSize, item, reportSize);
  }

  data[1] = sizeof(data) & 255;
  data[2] = sizeof(data) >> 8;
  data[3] = historyLimit;
  assert(Report::valid(data, sizeof(data), true));
  assert(!Report::valid(data, sizeof(data), false));
  assert(!Report::valid(data, sizeof(data) - 1, true));
  data[sizeof(data) - 1] = 127;
  assert(!Report::valid(data, sizeof(data), true));
}
