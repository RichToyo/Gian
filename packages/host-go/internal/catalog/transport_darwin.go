package catalog

/*
#cgo LDFLAGS: -framework CoreFoundation -framework CFNetwork
#include <CoreFoundation/CoreFoundation.h>
#include <CFNetwork/CFNetwork.h>
#include <stdlib.h>
#include <string.h>

// CFNetwork applies ExceptionsList and ExcludeSimpleHostnames locally.
// Do not execute PAC scripts, fetch PAC URLs or launch a subprocess.
static int manualProxy(const char *origin, char *host, int *port) {
	CFDictionaryRef settings = CFNetworkCopySystemProxySettings();
	if (!settings) return 0;
	CFURLRef url = CFURLCreateWithBytes(NULL, (const UInt8 *)origin, strlen(origin), kCFStringEncodingUTF8, NULL);
	CFArrayRef proxies = url ? CFNetworkCopyProxiesForURL(url, settings) : NULL;
	int kind = 0;
	if (proxies && CFArrayGetCount(proxies)) {
		CFDictionaryRef proxy = CFArrayGetValueAtIndex(proxies, 0);
		CFStringRef type = CFDictionaryGetValue(proxy, kCFProxyTypeKey);
		CFStringRef name = CFDictionaryGetValue(proxy, kCFProxyHostNameKey);
		CFNumberRef number = CFDictionaryGetValue(proxy, kCFProxyPortNumberKey);
		if (type && name && number && CFStringGetCString(name, host, 1024, kCFStringEncodingUTF8)
			&& CFNumberGetValue(number, kCFNumberIntType, port)) {
			if (CFEqual(type, kCFProxyTypeHTTP) || CFEqual(type, kCFProxyTypeHTTPS)) kind = 1;
			else if (CFEqual(type, kCFProxyTypeSOCKS)) kind = 2;
		}
	}
	if (proxies) CFRelease(proxies);
	if (url) CFRelease(url);
	CFRelease(settings);
	return kind;
}
*/
import "C"

import (
	"net"
	"net/url"
	"strconv"
	"unsafe"
)

func init() {
	catalogTransport.Proxy = catalogProxy(systemProxy)
}

func systemProxy(origin string) *url.URL {
	input := C.CString(origin)
	defer C.free(unsafe.Pointer(input))
	var host [1024]C.char
	var port C.int
	kind := C.manualProxy(input, &host[0], &port)
	if kind == 0 || port < 1 || port > 65535 {
		return nil
	}
	scheme := "http" // HTTPS destinations use CONNECT through the configured proxy.
	if kind == 2 {
		scheme = "socks5"
	}
	return &url.URL{Scheme: scheme, Host: net.JoinHostPort(C.GoString(&host[0]), strconv.Itoa(int(port)))}
}
