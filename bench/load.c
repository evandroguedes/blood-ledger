// One load generator for tiger-blood and TigerBeetle: the same transfers, in the same order,
// from the same number of clients, timed in the same way. Only the way to send them differs:
// tiger-blood's protocol over a socket, or TigerBeetle's own C client library.
//
//   load blood|tb ADDRESSES CLIENTS ACCOUNTS TRANSFERS BATCH INFLIGHT growing|random [plain|tags|history|both]
//
// With `tags`, every transfer has all three user_data fields, and with `history`, every account keeps
// its past balances.
//
// Each client keeps INFLIGHT requests of BATCH transfers under way. TigerBeetle's library packs
// small requests that are waiting into one message, and tiger-blood's server does the same.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <libdeflate.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include "tb_client.h"

#define MAX_BATCH 8189 // TigerBeetle's most; tiger-blood takes one more
#define HEADER 24
#define CREATED 0xffffffffu // the same in both

_Static_assert(sizeof(tb_transfer_t) == 128 && sizeof(tb_account_t) == 128, "both use 128 bytes");

static int blood, random_ids, tags, history, clients, batch, inflight;
static const char *addresses;
static uint64_t accounts, transfers, next_transfer;
static pthread_barrier_t barrier;

static void die(const char *what) { fprintf(stderr, "load: %s (%s)\n", what, strerror(errno)); exit(1); }
static uint64_t now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000000ull + t.tv_nsec; }
static uint64_t mix(uint64_t x) { x ^= x >> 30; x *= 0xbf58476d1ce4e5b9ull; x ^= x >> 27; x *= 0x94d049bb133111ebull; return x ^ x >> 31; }
static tb_uint128_t make_id(uint64_t n) { return random_ids ? ((tb_uint128_t)mix(n) << 64) | n : n; }

typedef struct slot {
    tb_batch_t packet;
    uint8_t *frame; // a header for tiger-blood, then the events
    uint32_t count;
    uint64_t sent;
    struct slot *next;
    int ok;
    uint32_t reply_size;
    uint8_t *reply;
} slot;

typedef struct client {
    pthread_t thread;
    int index, fd;
    tb_client_t tb;
    pthread_mutex_t lock;
    pthread_cond_t wake;
    slot *done, *slots;
    uint64_t *times, times_len, amount, first, last;
    uint8_t *in; // what has arrived on the socket
    size_t in_len;
} client;

// ---- TigerBeetle

static void on_done(uintptr_t context, tb_batch_t *packet, uint64_t timestamp, const uint8_t *data, uint32_t size) {
    (void)timestamp;
    client *c = (client *)context;
    slot *s = packet->user_data;
    s->ok = packet->status == TB_BATCH_OK;
    s->reply_size = size;
    if (s->ok) memcpy(s->reply, data, size);
    pthread_mutex_lock(&c->lock);
    s->next = c->done;
    c->done = s;
    pthread_cond_signal(&c->wake);
    pthread_mutex_unlock(&c->lock);
}

// ---- tiger-blood

static void send_all(int fd, const uint8_t *p, size_t n) {
    while (n) { ssize_t k = send(fd, p, n, MSG_NOSIGNAL); if (k <= 0) die("send"); p += k; n -= k; }
}

static void seal(slot *s, int op, uint64_t request, uint32_t body) {
    uint8_t *h = s->frame;
    memcpy(h, "BLG1", 4);
    uint16_t o = op, zero = 0;
    memcpy(h + 4, &o, 2); memcpy(h + 6, &zero, 2); memcpy(h + 8, &request, 8); memcpy(h + 16, &body, 4);
    uint32_t crc = libdeflate_crc32(0, h, 20);
    crc = libdeflate_crc32(crc, h + HEADER, body);
    memcpy(h + 20, &crc, 4);
}

#define IN_SIZE (4 << 20)
/// Waits for at least one whole answer. Links the slots that were answered.
static slot *receive(client *c, int *status) {
    slot *done = NULL;
    while (!done) {
        ssize_t k = recv(c->fd, c->in + c->in_len, IN_SIZE - c->in_len, 0);
        if (k <= 0) die("recv");
        c->in_len += k;
        size_t at = 0;
        while (c->in_len - at >= HEADER) {
            uint8_t *h = c->in + at;
            uint32_t len, crc; uint64_t request; uint16_t st;
            memcpy(&len, h + 16, 4); memcpy(&crc, h + 20, 4); memcpy(&request, h + 8, 8); memcpy(&st, h + 6, 2);
            if (c->in_len - at < HEADER + len) break;
            if (libdeflate_crc32(libdeflate_crc32(0, h, 20), h + HEADER, len) != crc) die("bad checksum");
            if (request == 0) die("refused");
            slot *s = &c->slots[request - 1];
            s->ok = st == 0;
            if (status) *status = st;
            s->reply_size = len;
            memcpy(s->reply, h + HEADER, len);
            s->next = done;
            done = s;
            at += HEADER + len;
        }
        memmove(c->in, c->in + at, c->in_len - at);
        c->in_len -= at;
    }
    return done;
}

static int dial(const char *address) {
    char host[64]; int port;
    if (sscanf(address, "%63[^:]:%d", host, &port) != 2) die("address must be host:port");
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port) };
    inet_pton(AF_INET, host, &a.sin_addr);
    int fd = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    if (connect(fd, (void *)&a, sizeof a)) { close(fd); return -1; }
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    return fd;
}

// ---- either

static void submit(client *c, slot *s, int op_blood, int op_tb, uint32_t size) {
    if (blood) {
        seal(s, op_blood, (s - c->slots) + 1, size);
        send_all(c->fd, s->frame, HEADER + size);
        return;
    }
    s->packet = (tb_batch_t){ .user_data = s, .data = s->frame + HEADER, .data_size = size, .operation = op_tb };
    if (tb_client_submit(&c->tb, &s->packet) != TB_CLIENT_SUCCESS) die("submit");
}

static slot *wait_done(client *c) {
    if (blood) return receive(c, NULL);
    pthread_mutex_lock(&c->lock);
    while (!c->done) pthread_cond_wait(&c->wake, &c->lock);
    slot *s = c->done;
    c->done = NULL;
    pthread_mutex_unlock(&c->lock);
    return s;
}

static void open_client(client *c) {
    c->slots = calloc(inflight, sizeof(slot));
    size_t room = inflight == 1 ? MAX_BATCH : (size_t)batch;
    for (int i = 0; i < inflight; i++) {
        size_t events = i == 0 ? MAX_BATCH : room;
        c->slots[i].frame = calloc(1, HEADER + events * 128);
        c->slots[i].reply = calloc(1, events * 128 + 128);
    }
    pthread_mutex_init(&c->lock, NULL);
    pthread_cond_init(&c->wake, NULL);
    if (!blood) {
        uint8_t cluster[16] = {0};
        if (tb_client_init(&c->tb, cluster, addresses, strlen(addresses), (uintptr_t)c, on_done) != TB_INIT_SUCCESS) die("init");
        return;
    }
    c->in = malloc(IN_SIZE);
    for (int tries = 0; tries < 100; tries++) { // look for the leader
        char *list = strdup(addresses), *save, *a = strtok_r(list, ",", &save);
        for (; a; a = strtok_r(NULL, ",", &save)) {
            if ((c->fd = dial(a)) < 0) continue;
            int status = -1;
            seal(&c->slots[0], 3, 1, 0);
            send_all(c->fd, c->slots[0].frame, HEADER);
            receive(c, &status);
            if (status == 0) { free(list); return; }
            close(c->fd);
        }
        free(list);
        usleep(100000);
    }
    die("no leader");
}

/// Fills a slot with the next transfers. False when there are none left.
static int fill(client *c, slot *s) {
    uint64_t from = __atomic_fetch_add(&next_transfer, batch, __ATOMIC_RELAXED);
    if (from >= transfers) return 0;
    s->count = transfers - from < (uint64_t)batch ? transfers - from : (uint64_t)batch;
    tb_transfer_t *t = (void *)(s->frame + HEADER);
    memset(t, 0, s->count * sizeof *t);
    for (uint32_t i = 0; i < s->count; i++) {
        uint64_t n = from + i + 1, r = mix(n * 0x9e3779b97f4a7c15ull), q = mix(r + n);
        uint64_t debit = r % accounts, credit = (debit + 1 + q % (accounts - 1)) % accounts;
        t[i].id = make_id(n);
        t[i].debit_account_id = make_id(debit + 1);
        t[i].credit_account_id = make_id(credit + 1);
        t[i].amount = 1 + (q >> 40) % 10000;
        t[i].ledger = 1;
        t[i].code = 1;
        if (tags) { // an order with four transfers, one of 100,000 customers, and one of 1000 shops
            t[i].user_data_128 = (tb_uint128_t)mix(n / 4 + 1) << 64 | 1;
            t[i].user_data_64 = 1 + (q >> 20) % 100000;
            t[i].user_data_32 = 1 + (r >> 40) % 1000;
        }
        c->amount += (uint64_t)t[i].amount;
    }
    return 1;
}

static void check(slot *s) {
    if (!s->ok || s->reply_size != s->count * 16) die("a request failed");
    tb_create_transfer_result_t *r = (void *)s->reply;
    for (uint32_t i = 0; i < s->count; i++)
        if (r[i].status != CREATED) { fprintf(stderr, "status %u\n", r[i].status); die("a transfer was refused"); }
}

static void *run(void *arg) {
    client *c = arg;
    c->times = malloc((transfers / batch + 2) * sizeof(uint64_t));
    pthread_barrier_wait(&barrier);
    c->first = now();
    int busy = 0;
    for (int i = 0; i < inflight; i++) {
        slot *s = &c->slots[i];
        if (!fill(c, s)) break;
        s->sent = now();
        submit(c, s, 2, TB_OPERATION_CREATE_TRANSFERS, s->count * 128);
        busy++;
    }
    while (busy) {
        slot *s = wait_done(c), *next;
        uint64_t t = now();
        for (; s; s = next) {
            next = s->next;
            check(s);
            c->times[c->times_len++] = t - s->sent;
            busy--;
            if (!fill(c, s)) continue;
            s->sent = now();
            submit(c, s, 2, TB_OPERATION_CREATE_TRANSFERS, s->count * 128);
            busy++;
        }
    }
    c->last = now();
    return NULL;
}

static int by_size(const void *a, const void *b) { uint64_t x = *(uint64_t *)a, y = *(uint64_t *)b; return x < y ? -1 : x > y; }

int main(int argc, char **argv) {
    if (argc != 9 && argc != 10) { fprintf(stderr, "usage: load blood|tb ADDRESSES CLIENTS ACCOUNTS TRANSFERS BATCH INFLIGHT growing|random [plain|tags|history|both]\n"); return 2; }
    blood = !strcmp(argv[1], "blood");
    addresses = argv[2];
    clients = atoi(argv[3]); accounts = strtoull(argv[4], 0, 10); transfers = strtoull(argv[5], 0, 10);
    batch = atoi(argv[6]); inflight = atoi(argv[7]); random_ids = !strcmp(argv[8], "random");
    const char *extra = argc == 10 ? argv[9] : "plain";
    tags = !strcmp(extra, "tags") || !strcmp(extra, "both");
    history = !strcmp(extra, "history") || !strcmp(extra, "both");
    if (!tags && !history && strcmp(extra, "plain")) die("bad argument");
    if (batch < 1 || batch > MAX_BATCH || accounts < 2 || clients < 1 || inflight < 1) die("bad argument");

    client *all = calloc(clients, sizeof *all);
    for (int i = 0; i < clients; i++) { all[i].index = i; open_client(&all[i]); }

    slot *s = &all[0].slots[0];
    for (uint64_t made = 0; made < accounts;) {
        s->count = accounts - made < MAX_BATCH ? accounts - made : MAX_BATCH;
        tb_account_t *a = (void *)(s->frame + HEADER);
        memset(a, 0, s->count * sizeof *a);
        for (uint32_t i = 0; i < s->count; i++) { a[i].id = make_id(made + i + 1); a[i].ledger = 1; a[i].code = 1; a[i].flags = history ? TB_ACCOUNT_HISTORY : 0; }
        submit(&all[0], s, 1, TB_OPERATION_CREATE_ACCOUNTS, s->count * 128);
        check(wait_done(&all[0]));
        made += s->count;
    }

    pthread_barrier_init(&barrier, NULL, clients);
    for (int i = 0; i < clients; i++) pthread_create(&all[i].thread, NULL, run, &all[i]);
    uint64_t first = ~0ull, last = 0, amount = 0, n = 0;
    for (int i = 0; i < clients; i++) {
        pthread_join(all[i].thread, NULL);
        if (all[i].first < first) first = all[i].first;
        if (all[i].last > last) last = all[i].last;
        amount += all[i].amount; n += all[i].times_len;
    }
    uint64_t *times = malloc(n * 8), at = 0;
    for (int i = 0; i < clients; i++) { memcpy(times + at, all[i].times, all[i].times_len * 8); at += all[i].times_len; }
    qsort(times, n, 8, by_size);

    // Every account's totals must add up to what was sent.
    uint64_t debits = 0, credits = 0;
    for (uint64_t seen = 0; seen < accounts;) {
        uint32_t count = accounts - seen < MAX_BATCH ? accounts - seen : MAX_BATCH;
        tb_uint128_t *ids = (void *)(s->frame + HEADER);
        for (uint32_t i = 0; i < count; i++) ids[i] = make_id(seen + i + 1);
        submit(&all[0], s, 3, TB_OPERATION_LOOKUP_ACCOUNTS, count * 16);
        wait_done(&all[0]);
        if (!s->ok || s->reply_size != count * 128) die("lookup failed");
        tb_account_t *a = (void *)s->reply;
        for (uint32_t i = 0; i < count; i++) { debits += (uint64_t)a[i].debits_posted; credits += (uint64_t)a[i].credits_posted; }
        seen += count;
    }
    if (debits != amount || credits != amount) die("the balances are wrong");

    printf("%.0f\t%.3f\t%.3f\t%.3f\t%.3f\n", transfers / ((last - first) / 1e9), (last - first) / 1e9,
        times[n / 2] / 1e6, times[(uint64_t)(n * 0.99)] / 1e6, times[n - 1] / 1e6);
    return 0;
}
