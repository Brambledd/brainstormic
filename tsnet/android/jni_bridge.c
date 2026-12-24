#include <jni.h>
#include <stdlib.h>

extern char* BsTsnetStart(char* stateDir, char* hostname, char* controlURL);
extern char* BsTsnetStatus(void);
extern char* BsTsnetLogout(void);
extern void BsTsnetStop(void);
extern void BsTsnetUpdateNetwork(char* interfacesJSON, char* defaultIfName);
extern char* BsTsnetRequest(char* address, char* path, char* pin, char* token, char* bodyJSON, int timeoutMs);
extern void BsTsnetFree(char* ptr);

static jstring take_cstr(JNIEnv* env, char* raw) {
    if (raw == NULL) {
        return (*env)->NewStringUTF(env, "{}");
    }
    jstring result = (*env)->NewStringUTF(env, raw);
    BsTsnetFree(raw);
    return result;
}

JNIEXPORT jstring JNICALL
Java_com_brainstormic_companion_TailnetBridge_nativeStart(
    JNIEnv* env, jclass clazz, jstring stateDir, jstring hostname, jstring controlUrl) {
    (void)clazz;
    const char* sDir = stateDir ? (*env)->GetStringUTFChars(env, stateDir, NULL) : "";
    const char* sHost = hostname ? (*env)->GetStringUTFChars(env, hostname, NULL) : "";
    const char* sCtrl = controlUrl ? (*env)->GetStringUTFChars(env, controlUrl, NULL) : "";
    char* out = BsTsnetStart((char*)sDir, (char*)sHost, (char*)sCtrl);
    if (stateDir) (*env)->ReleaseStringUTFChars(env, stateDir, sDir);
    if (hostname) (*env)->ReleaseStringUTFChars(env, hostname, sHost);
    if (controlUrl) (*env)->ReleaseStringUTFChars(env, controlUrl, sCtrl);
    return take_cstr(env, out);
}

JNIEXPORT jstring JNICALL
Java_com_brainstormic_companion_TailnetBridge_nativeStatus(JNIEnv* env, jclass clazz) {
    (void)clazz;
    return take_cstr(env, BsTsnetStatus());
}

JNIEXPORT jstring JNICALL
Java_com_brainstormic_companion_TailnetBridge_nativeLogout(JNIEnv* env, jclass clazz) {
    (void)clazz;
    return take_cstr(env, BsTsnetLogout());
}

JNIEXPORT void JNICALL
Java_com_brainstormic_companion_TailnetBridge_nativeStop(JNIEnv* env, jclass clazz) {
    (void)env;
    (void)clazz;
    BsTsnetStop();
}

JNIEXPORT void JNICALL
Java_com_brainstormic_companion_TailnetBridge_nativeUpdateNetwork(
    JNIEnv* env, jclass clazz, jstring interfacesJson, jstring defaultIfName) {
    (void)clazz;
    const char* sIfs = interfacesJson ? (*env)->GetStringUTFChars(env, interfacesJson, NULL) : "[]";
    const char* sDef = defaultIfName ? (*env)->GetStringUTFChars(env, defaultIfName, NULL) : "";
    BsTsnetUpdateNetwork((char*)sIfs, (char*)sDef);
    if (interfacesJson) (*env)->ReleaseStringUTFChars(env, interfacesJson, sIfs);
    if (defaultIfName) (*env)->ReleaseStringUTFChars(env, defaultIfName, sDef);
}

JNIEXPORT jstring JNICALL
Java_com_brainstormic_companion_TailnetBridge_nativeRequest(
    JNIEnv* env, jclass clazz, jstring address, jstring path, jstring pin, jstring token, jstring bodyJson, jint timeoutMs) {
    (void)clazz;
    const char* sAddr = address ? (*env)->GetStringUTFChars(env, address, NULL) : "";
    const char* sPath = path ? (*env)->GetStringUTFChars(env, path, NULL) : "";
    const char* sPin = pin ? (*env)->GetStringUTFChars(env, pin, NULL) : "";
    const char* sTok = token ? (*env)->GetStringUTFChars(env, token, NULL) : "";
    const char* sBody = bodyJson ? (*env)->GetStringUTFChars(env, bodyJson, NULL) : "";
    char* out = BsTsnetRequest((char*)sAddr, (char*)sPath, (char*)sPin, (char*)sTok, (char*)sBody, (int)timeoutMs);
    if (address) (*env)->ReleaseStringUTFChars(env, address, sAddr);
    if (path) (*env)->ReleaseStringUTFChars(env, path, sPath);
    if (pin) (*env)->ReleaseStringUTFChars(env, pin, sPin);
    if (token) (*env)->ReleaseStringUTFChars(env, token, sTok);
    if (bodyJson) (*env)->ReleaseStringUTFChars(env, bodyJson, sBody);
    return take_cstr(env, out);
}
