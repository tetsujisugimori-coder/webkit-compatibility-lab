// Synthetic-ONLY observation wrapper; no message mutation, no delay, no IPC injection.
// Explicitly loaded solely into the dedicated fresh browser process tree by the harness.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

typedef ssize_t (*send_fn)(int,const struct msghdr*,int);
typedef ssize_t (*recv_fn)(int,struct msghdr*,int);
static send_fn actual_send;
static recv_fn actual_recv;
static int logfd=-1;
static atomic_uint dropped=0;
static void record_line(const char *line,size_t len){
    ssize_t result=write(logfd,line,len);
    if(result<0||(size_t)result!=len)atomic_fetch_add_explicit(&dropped,1,memory_order_relaxed);
}
static char marker[44], role[128];
static uint64_t ns(clockid_t id){
    struct timespec t={0}; if(clock_gettime(id,&t)!=0)return 0;
    return (uint64_t)t.tv_sec*1000000000ULL+(uint64_t)t.tv_nsec;
}
static int marker_ok(const char *x) {
    if(!x||strlen(x)!=43||strncmp(x,"ipc153-",7))return 0;
    for(size_t i=7;i<43;i++)if(!((x[i]>='0'&&x[i]<='9')||(x[i]>='a'&&x[i]<='f')||x[i]=='-'))return 0;
    return 1;
}
__attribute__((constructor)) static void init(void){
    actual_send=(send_fn)dlsym(RTLD_NEXT,"sendmsg");
    actual_recv=(recv_fn)dlsym(RTLD_NEXT,"recvmsg");
    const char *m=getenv("IPC153_KEY"),*p=getenv("IPC153_LOG_PATH");
    if(!marker_ok(m)||!p||p[0]!='/'||!actual_send||!actual_recv)return;
    memcpy(marker,m,44);
    char exe[4096];ssize_t n=readlink("/proc/self/exe",exe,sizeof(exe)-1);
    if(n<=0)return;
    exe[n]=0;const char *base=strrchr(exe,'/');base=base?base+1:exe;
    if(strcmp(base,"MiniBrowser")&&strcmp(base,"WPEWebProcess")&&strcmp(base,"WPENetworkProcess")&&strcmp(base,"WebKitWebProcess")&&strcmp(base,"WebKitNetworkProcess")&&strcmp(base,"python3")&&strcmp(base,"python3.12")&&strcmp(base,"python3.13"))return;
    if(strlen(base)>=sizeof(role))return;
    memcpy(role,base,strlen(base)+1);
    logfd=open(p,O_WRONLY|O_APPEND|O_CLOEXEC|O_NOFOLLOW);
    if(logfd<0)return;
    struct stat st;if(fstat(logfd,&st)||!S_ISREG(st.st_mode)||st.st_uid!=getuid()){close(logfd);logfd=-1;return;}
    char line[256];int len=snprintf(line,sizeof(line),"LOAD %d %ld %s %" PRIu64 " %" PRIu64 "\n",getpid(),syscall(SYS_gettid),role,ns(CLOCK_MONOTONIC),ns(CLOCK_REALTIME));
    if(len>0&&(size_t)len<sizeof(line))record_line(line,(size_t)len);
}
static void observe(int fd,const struct msghdr *msg,ssize_t ret,const char *dir){
    if(logfd<0||ret<=0||!msg||!msg->msg_iov||!msg->msg_iovlen)return;
    uint64_t mono=ns(CLOCK_MONOTONIC),wall=ns(CLOCK_REALTIME);
    int domain=0;socklen_t sl=sizeof(domain);
    if(getsockopt(fd,SOL_SOCKET,SO_DOMAIN,&domain,&sl)||domain!=AF_UNIX)return;
    // Scan only successfully transferred bytes, only exact synthetic marker. No payload dumps.
    size_t remaining=(size_t)ret, matched=0, scanned=0;int found=0;
    uint64_t hash=1469598103934665603ULL;
    for(size_t i=0;i<msg->msg_iovlen&&remaining&&i<1024;i++){
        size_t len=msg->msg_iov[i].iov_len;
        if(len>remaining)len=remaining;
        const unsigned char *b=msg->msg_iov[i].iov_base;
        if(!b)break;
        for(size_t j=0;j<len&&scanned<65536;j++,scanned++){
            unsigned char c=b[j];hash=(hash^c)*1099511628211ULL;
            if(c==(unsigned char)marker[matched]){if(++matched==43){found=1;matched=0;}}
            else matched=(c==(unsigned char)marker[0])?1:0;
        }
        remaining-=len;if(scanned>=65536)break;
    }
    if(!found)return;
    struct stat st={0};if(fstat(fd,&st))return;
    char line[512];
    int len=snprintf(line,sizeof(line),"IPC %d %ld %s %s %" PRIu64 " %" PRIu64 " %ju %zd %zu %016" PRIx64 " %s\n",getpid(),syscall(SYS_gettid),role,dir,mono,wall,(uintmax_t)st.st_ino,ret,scanned,hash,marker);
    if(len>0&&(size_t)len<sizeof(line))record_line(line,(size_t)len);
}
ssize_t sendmsg(int fd,const struct msghdr *msg,int flags){
    send_fn f=actual_send?actual_send:(send_fn)dlsym(RTLD_NEXT,"sendmsg");
    if(!f){errno=ENOSYS;return -1;}
    ssize_t ret=f(fd,msg,flags);int saved=errno;observe(fd,msg,ret,"send");errno=saved;return ret;
}
ssize_t recvmsg(int fd,struct msghdr *msg,int flags){
    recv_fn f=actual_recv?actual_recv:(recv_fn)dlsym(RTLD_NEXT,"recvmsg");
    if(!f){errno=ENOSYS;return -1;}
    ssize_t ret=f(fd,msg,flags);int saved=errno;observe(fd,msg,ret,"recv");errno=saved;return ret;
}

__attribute__((destructor)) static void report_drops(void){
    unsigned n=atomic_load_explicit(&dropped,memory_order_relaxed);
    if(logfd>=0&&n){char line[128];int len=snprintf(line,sizeof(line),"DROPPED %d %u\n",getpid(),n);
    if(len>0&&(size_t)len<sizeof(line))record_line(line,(size_t)len);}
}
