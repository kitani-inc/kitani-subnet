// NVRTC kernels for the fixed v1 challenge. Each SHAKE invocation expands one A row or B column.
typedef unsigned char byte;
typedef unsigned int u32;
typedef unsigned long long u64;
__device__ __forceinline__ u64 rol(u64 x, int n) { return (x << n) | (x >> (64 - n)); }
__constant__ u64 rc[24] = {
  0x1ULL,0x8082ULL,0x800000000000808aULL,0x8000000080008000ULL,0x808bULL,0x80000001ULL,
  0x8000000080008081ULL,0x8000000000008009ULL,0x8aULL,0x88ULL,0x80008009ULL,0x8000000aULL,
  0x8000808bULL,0x800000000000008bULL,0x8000000000008089ULL,0x8000000000008003ULL,
  0x8000000000008002ULL,0x8000000000000080ULL,0x800aULL,0x800000008000000aULL,
  0x8000000080008081ULL,0x8000000000008080ULL,0x80000001ULL,0x8000000080008008ULL};
__constant__ int lane[24] = {10,7,11,17,18,3,5,16,8,21,24,4,15,23,19,13,12,2,20,14,22,9,6,1};
__constant__ int rotation[24] = {1,3,6,10,15,21,28,36,45,55,2,14,27,41,56,8,25,43,62,18,39,61,20,44};
__device__ void keccak(u64 *a) {
  for (int round = 0; round < 24; ++round) {
    u64 c[5];
    #pragma unroll
    for (int x = 0; x < 5; ++x) c[x] = a[x]^a[x+5]^a[x+10]^a[x+15]^a[x+20];
    #pragma unroll
    for (int x = 0; x < 5; ++x) {
      u64 d = c[(x+4)%5] ^ rol(c[(x+1)%5],1);
      #pragma unroll
      for (int y = 0; y < 25; y += 5) a[y+x] ^= d;
    }
    u64 prev = a[1];
    #pragma unroll
    for (int i = 0; i < 24; ++i) {
      int j = lane[i]; u64 saved = a[j]; a[j] = rol(prev,rotation[i]); prev = saved;
    }
    #pragma unroll
    for (int y = 0; y < 25; y += 5) {
      #pragma unroll
      for (int x = 0; x < 5; ++x) c[x] = a[y+x];
      #pragma unroll
      for (int x = 0; x < 5; ++x) a[y+x] = c[x] ^ (~c[(x+1)%5] & c[(x+2)%5]);
    }
    a[0] ^= rc[round];
  }
}
__device__ void put(u64 *state, int offset, byte b) {
  state[offset/8] |= (u64)b << (8*(offset%8));
}
extern "C" __global__ void operands(const byte *nonce, u32 first, int n, int batch, signed char *a, signed char *b) {
  int line = blockIdx.x*blockDim.x + threadIdx.x;
  if (line >= n*batch*2) return;
  bool second = line >= n*batch;
  int vector = second ? line-n*batch : line;
  int row = vector % n, component = vector / n;
  u32 product = first + component;
  const char domain[] = "kitani/gpu-work/v1/A";
  int p = 0; u64 state[25] = {};
  for (; p < (int)sizeof(domain)-2; ++p) put(state, p, domain[p]);
  put(state, p++, second ? 'B' : 'A');
  for (int j = 0; j < 32; ++j) put(state, p++, nonce[j]);
  for (int j = 3; j >= 0; --j) put(state, p++, (byte)(product >> (8*j)));
  for (int j = 3; j >= 0; --j) put(state, p++, (byte)(row >> (8*j)));
  put(state, p, 0x1f); put(state, 135, 0x80);
  // A is [n, batch*n], B is [batch*n, n]. One exact GEMM sums all component products.
  signed char *out = second ? b + component*n*n + row : a + row*batch*n + component*n;
  int stride = second ? n : 1;
  for (int k = 0; k < n; k += 136) {
    keccak(state);
    for (int j = 0; j < 136 && k+j < n; ++j) out[(k+j)*stride] = (int)((state[j/8] >> (8*(j%8))) & 3) - 2;
  }
}

__constant__ u32 initial[8] = {0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19};
__constant__ u32 k256[64] = {
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
__device__ __forceinline__ u32 ror(u32 x, int n) { return (x >> n) | (x << (32-n)); }
// All v1 messages have sizes divisible by 64 bytes.
extern "C" __global__ void hashes(const byte *src, int bytes, byte *dst, int count) {
  int i = blockIdx.x*blockDim.x + threadIdx.x;
  if (i >= count) return;
  const byte *data = src + i*bytes;
  u32 h[8];
  #pragma unroll
  for (int j = 0; j < 8; ++j) h[j] = initial[j];
  for (int offset = 0; offset <= bytes; offset += 64) {
    u32 w[16];
    #pragma unroll
    for (int j = 0; j < 16; ++j) {
      if (offset == bytes) w[j] = j == 0 ? 0x80000000u : (j == 15 ? bytes*8u : 0);
      else {
        const byte *p = data + offset + j*4;
        w[j] = ((u32)p[0]<<24) | ((u32)p[1]<<16) | ((u32)p[2]<<8) | p[3];
      }
    }
    u32 a=h[0], b=h[1], c=h[2], d=h[3], e=h[4], f=h[5], g=h[6], z=h[7];
    for (int j = 0; j < 64; ++j) {
      if (j >= 16) {
        u32 x = w[(j+1)%16], y = w[(j+14)%16];
        w[j%16] += (ror(x,7)^ror(x,18)^(x>>3)) + w[(j+9)%16] + (ror(y,17)^ror(y,19)^(y>>10));
      }
      u32 t = z + (ror(e,6)^ror(e,11)^ror(e,25)) + ((e&f)^(~e&g)) + k256[j] + w[j%16];
      z=g; g=f; f=e; e=d+t; d=c; c=b; b=a;
      a=t + (ror(b,2)^ror(b,13)^ror(b,22)) + ((b&c)^(b&d)^(c&d));
    }
    h[0]+=a; h[1]+=b; h[2]+=c; h[3]+=d; h[4]+=e; h[5]+=f; h[6]+=g; h[7]+=z;
  }
  for (int j = 0; j < 8; ++j) for (int k = 0; k < 4; ++k)
    dst[i*32+j*4+k] = (byte)(h[j] >> (24-8*k));
}
