#if defined(__x86_64__) && defined(__linux__)
#include <stdint.h>
// Exact IEEE-754 round-to-nearest-even double -> binary16 conversion for
// AlmaLinux 8 GCC 8 libgcc (which lacks __truncdfhf2). Uses float return to
// match the SysV x86_64 ABI (%xmm0 low 16 bits) without requiring _Float16.
float __truncdfhf2(double a) {
  uint64_t x;
  __builtin_memcpy(&x, &a, sizeof(x));
  uint16_t sign = (uint16_t)((x >> 48) & 0x8000u);
  int32_t exp = (int32_t)((x >> 52) & 0x7ffu) - 1023;
  uint64_t mant = x & 0x000fffffffffffffull;
  uint16_t res;
  if (exp == 1024) {
    res = mant ? (uint16_t)(sign | 0x7e00u) : (uint16_t)(sign | 0x7c00u);
  } else if (exp > 15) {
    res = (uint16_t)(sign | 0x7c00u);
  } else if (exp >= -14) {
    uint64_t hm = mant >> 42;
    uint64_t rem = mant & 0x000003ffffffffffull;
    if (rem > 0x0000020000000000ull || (rem == 0x0000020000000000ull && (hm & 1u))) {
      hm += 1;
      if (hm == 1024u) {
        hm = 0;
        exp += 1;
      }
    }
    res = (exp > 15) ? (uint16_t)(sign | 0x7c00u)
                     : (uint16_t)(sign | (uint16_t)((exp + 15) << 10) | (uint16_t)hm);
  } else if (exp < -25) {
    res = sign;
  } else {
    uint64_t full = mant | 0x0010000000000000ull;
    int sh = (-14 - exp) + 42;
    uint64_t hm = full >> sh;
    uint64_t rem = full & ((1ull << sh) - 1ull);
    uint64_t half = 1ull << (sh - 1);
    if (rem > half || (rem == half && (hm & 1u))) hm += 1;
    res = (uint16_t)(sign | (uint16_t)hm);
  }
  uint32_t u32 = (uint32_t)res;
  float f;
  __builtin_memcpy(&f, &u32, sizeof(f));
  return f;
}
#endif
