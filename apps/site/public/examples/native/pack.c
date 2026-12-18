#ifdef __wasm__
#include <stdint.h>
#else
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <stdint.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>
#endif

enum { W = 320, H = 150, ink = 0x172c29, orange = 0xf45b2d, paper = 0xfff8dd };
static uint32_t *screen;
static void rect(int x, int y, int w, int h, unsigned rgb) {
    for (int row = y; row < y + h; ++row)
        for (int col = x; col < x + w; ++col)
            screen[row * W + col] = 0xff000000 | rgb;
}
static void mountain(int x, int y, int size, unsigned rgb) {
    for (int i = 0; i < size; ++i)
        rect(x-i, y+i, 2*i+1, 1, rgb);
}

static void draw(unsigned mask) {
    rect(0,0,W,H,0xa7d2d7);
    for(int y=-16; y<=16; y++)
        for(int x=-16; x<=16; x++)
            if (x*x+y*y<=256) rect(34+x,32+y,1,1,0xfdd465);
    mountain(99,12,72,0x59898a);
    mountain(99,12,20,paper);
    mountain(55,32,59,0x406963);
    mountain(55,32,14,paper);
    rect(0,84,W,66,0x87a44f);
    for (int i=0; i<6; ++i) {
        int x=18+i*28, y=48+(i*13)%27;
        mountain(x,y,16,ink);
        mountain(x,y+10,17,ink);
        rect(x-2,y+22,4,14,ink);
    }
    rect(38,120,94,4,0x46644a);
    mountain(78,67,54,ink);
    mountain(78,72,47,orange);
    mountain(78,86,34,ink);
    if (mask==7) mountain(78,91,27,0xffce56);
    rect(180,0,140,H,paper);
    rect(180,0,3,H,ink);
    const char *names[]={"TENT","WATER","MAP"};
    const unsigned char glyphs[26][7]={
        ['A'-'A']={14,17,17,31,17,17,17}, ['E'-'A']={31,16,16,30,16,16,31},
        ['M'-'A']={17,27,21,21,17,17,17}, ['N'-'A']={17,17,25,21,19,17,17},
        ['P'-'A']={30,17,17,30,16,16,16}, ['R'-'A']={30,17,17,30,20,18,17},
        ['T'-'A']={31,4,4,4,4,4,4}, ['W'-'A']={17,17,17,21,21,27,17}
    };
    for (int i=0; i<3; ++i) {
        int y=17+i*36, done=mask & (1u<<i);
        rect(198,y,22,22,ink);
        rect(201,y+3,16,16,done?0x367449:paper);
        if (done) {
            for(int q=0;q<5;q++)rect(203+q,y+10+q,2,3,paper);
            for(int q=0;q<8;q++)rect(207+q,y+14-q,2,3,paper);
        }
        for(int j=0; names[i][j]; ++j) {
            const unsigned char *glyph=glyphs[names[i][j]-'A'];
            for(int k=0; k<35; ++k)
                if(glyph[k/5] & (16u>>(k%5)))rect(231+j*14+(k%5)*2,y+4+(k/5)*2,2,2,ink);
        }
        rect(198+i*35,126,31,7,done?0x367449:0xd8d0b9);
    }
}

#ifdef __wasm__
static uint32_t pixels[W*H];
__attribute__((export_name("render")))
uint32_t *render(unsigned mask) {
    screen=pixels;
    draw(mask & 7);
    for (int i=0; i<W*H; ++i) {
        uint32_t c=pixels[i];
        pixels[i]=(c&0xff00ff00)|((c&255)<<16)|((c>>16)&255);
    }
    return pixels;
}
#else
int main(void) {
    int fb=open("/dev/fb0",O_RDWR), keys=open("/dev/input/event0",O_RDONLY);
    struct fb_var_screeninfo mode;
    if(fb<0 || keys<0 || ioctl(fb,FBIOGET_VSCREENINFO,&mode)<0 ||
       mode.xres!=W || mode.yres!=H || mode.bits_per_pixel!=32) return 1;
    screen=mmap(0,W*H*4,PROT_READ|PROT_WRITE,MAP_SHARED,fb,0);
    if(screen==MAP_FAILED)return 2;
    unsigned mask=0;
    draw(mask);
    struct input_event e;
    while(read(keys,&e,sizeof e)==sizeof e){
        if(e.type!=EV_KEY||e.value!=1)continue;
        if(e.code==KEY_ESC)break;
        if(e.code>=KEY_1 && e.code<=KEY_3) {
            mask^=1u<<(e.code-KEY_1);
            draw(mask);
        }
    }
    return 0;
}
#endif
