Pod::Spec.new do |s|
  s.name = 'T3VoiceTranscription'
  s.version = '1.0.0'
  s.summary = 'Local recording conversion and Gemma 4 on-device voice understanding for T3 Code dictation.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.swift_version = '5.10'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
  if defined?(spm_dependency)
    spm_dependency(
      s,
      url: 'https://github.com/google-ai-edge/LiteRT-LM.git',
      requirement: { :kind => 'exactVersion', :version => '0.19.1' },
      products: ['LiteRTLM']
    )
  end
  s.source_files = '*.swift'
  s.frameworks = 'AudioToolbox', 'AVFoundation', 'Accelerate'
end
