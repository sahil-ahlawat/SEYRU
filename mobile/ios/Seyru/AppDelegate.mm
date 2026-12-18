#import "AppDelegate.h"

#import <React/RCTBundleURLProvider.h>
#import "Seyru-Swift.h"

@interface AppDelegate ()
@property (nonatomic, strong) SeyruCallKitManager *callKitManager;
@end

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  self.moduleName = @"Seyru";
  self.initialProps = @{};
  self.callKitManager = [[SeyruCallKitManager alloc] init];
  [self.callKitManager registerVoipPush];
  BOOL ok = [super application:application didFinishLaunchingWithOptions:launchOptions];
  UIView *rootView = self.window.rootViewController.view;
  if (rootView != nil) {
    [SceneDelegate installCoverOn:rootView];
  }
  return ok;
}

- (void)applicationWillResignActive:(UIApplication *)application
{
  [SceneDelegate setPrivacyCoverVisible:YES];
  if ([[RCTAppDelegate class] instancesRespondToSelector:@selector(applicationWillResignActive:)]) {
    [super applicationWillResignActive:application];
  }
}

- (void)applicationDidEnterBackground:(UIApplication *)application
{
  [SceneDelegate setPrivacyCoverVisible:YES];
  [super applicationDidEnterBackground:application];
}

- (NSURL *)sourceURLForBridge:(RCTBridge *)bridge
{
  return [self bundleURL];
}

- (NSURL *)bundleURL
{
#if DEBUG
  NSURL *bundled = [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
  if (bundled != nil) {
    return bundled;
  }
  return [[RCTBundleURLProvider sharedSettings] jsBundleURLForBundleRoot:@"index"];
#else
  return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
#endif
}

@end
