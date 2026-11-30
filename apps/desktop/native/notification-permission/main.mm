#import <UserNotifications/UserNotifications.h>
#include <node_api.h>
#include <stdint.h>

// Query from Electron's main process so macOS resolves the signed app identity.
static void Complete(napi_env env, napi_value callback, void*, void* data) {
  if (!env) return;
  napi_value status, receiver;
  napi_create_int32(env, static_cast<int32_t>(reinterpret_cast<intptr_t>(data)), &status);
  napi_get_undefined(env, &receiver);
  napi_call_function(env, receiver, callback, 1, &status, nullptr);
}

static napi_value Read(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], name, result;
  bool request = false;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 2 || napi_get_value_bool(env, args[0], &request) != napi_ok) {
    napi_throw_type_error(env, nullptr, "Expected a request flag and callback");
    return nullptr;
  }
  napi_create_string_utf8(env, "macOS notification authorization", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function callback;
  if (napi_create_threadsafe_function(env, args[1], nullptr, name, 0, 1, nullptr,
      nullptr, nullptr, Complete, &callback) != napi_ok) {
    napi_throw_error(env, nullptr, "Could not read notification authorization");
    return nullptr;
  }
  napi_unref_threadsafe_function(env, callback);
  void (^finish)(NSInteger) = ^(NSInteger status) {
    napi_call_threadsafe_function(callback, reinterpret_cast<void*>(static_cast<intptr_t>(status)), napi_tsfn_nonblocking);
    napi_release_threadsafe_function(callback, napi_tsfn_release);
  };
  @try {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
      if (request && settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
        [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
          completionHandler:^(BOOL granted, NSError *error) {
            finish(error ? -1 : granted ? UNAuthorizationStatusAuthorized : UNAuthorizationStatusDenied);
          }];
      } else {
        finish(settings.authorizationStatus);
      }
    }];
  } @catch (NSException *) {
    finish(-1);
  }
  napi_get_undefined(env, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value read;
  napi_create_function(env, "read", NAPI_AUTO_LENGTH, Read, nullptr, &read);
  napi_set_named_property(env, exports, "read", read);
  return exports;
}
