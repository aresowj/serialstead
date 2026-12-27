require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'SerialsteadNative'
  s.version = package['version']
  s.summary = 'Native iOS bridges for Serialstead (SQLite, StoreKit, CloudKit).'
  s.license = 'AGPL-3.0-only'
  s.homepage = 'https://github.com/aresowj/serialstead'
  s.author = 'Serialstead contributors'
  s.source = { :git => '.', :tag => s.version.to_s }
  s.source_files = 'ios/Plugin/**/*.{swift,h,m,c,cc,mm,cpp}'
  s.ios.deployment_target = '14.0'
  s.swift_version = '5.1'
  s.dependency 'Capacitor'
end
