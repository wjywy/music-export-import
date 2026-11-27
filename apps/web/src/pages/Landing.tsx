import { Link } from 'react-router-dom';
import { ArrowRight } from '../components/Icons';
import { Seo } from '../components/Seo';
import { useAuth } from '../context/AuthContext';
import { PLAYLIST_SOURCE_NAMES } from '../lib/platforms';
import { HOME_FAQ, SITE } from '../lib/seo';

export function Landing() {
  const { user } = useAuth();
  const startPath = user ? '/app/import' : '/register';

  return (
    <div>
      <Seo description={SITE.description} faq={HOME_FAQ} includeApp />

      <div className="landing-hero">
        <div className="hero">
          <h1>
            把歌单，
            <br />
            渡到对岸。
          </h1>
          <p className="hero-lede">粘贴公开歌单链接，把收藏的歌带到下一个平台。</p>
          <div className="hero-actions">
            <Link className="btn btn-primary" to={startPath}>
              开始迁移
              <ArrowRight size={15} />
            </Link>
            {!user ? (
              <Link className="btn btn-ghost" to="/login">
                我已有账号
              </Link>
            ) : null}
          </div>
        </div>

        <div className="platform-cards">
          <div className="platform-card">
            <h2 className="platform-card-head">歌单来源</h2>
            <p>{PLAYLIST_SOURCE_NAMES}的公开歌单。</p>
          </div>
          <div className="platform-card">
            <h2 className="platform-card-head">迁移方式</h2>
            <p>可迁往 QQ 音乐、网易云音乐或 Apple Music。酷狗、汽水和酷我提供账号写入试用，开放状态以迁移面板为准。</p>
          </div>
        </div>
      </div>

      <section className="section" aria-labelledby="how-title">
        <div className="section-head">
          <span className="eyebrow">怎么用</span>
          <h2 id="how-title">三步，搬完。</h2>
        </div>
        <div className="steps">
          <div className="step">
            <span className="step-no">01</span>
            <div>
              <h3 className="step-name">粘贴歌单链接</h3>
              <p className="step-text">复制原平台的公开歌单链接或分享文案，粘贴到渡口。</p>
            </div>
          </div>
          <div className="step">
            <span className="step-no">02</span>
            <div>
              <h3 className="step-name">选择目标平台</h3>
              <p className="step-text">
                QQ 音乐、网易云音乐和酷狗音乐可以扫码连接。Apple Music 按页面提示授权或打开导入链接。
              </p>
            </div>
          </div>
          <div className="step">
            <span className="step-no">03</span>
            <div>
              <h3 className="step-name">完成导入</h3>
              <p className="step-text">
                按目标平台的提示完成迁移。
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="section" id="faq" aria-labelledby="faq-title">
        <div className="section-head">
          <span className="eyebrow">常见问题</span>
          <h2 id="faq-title">迁移之前，你可能想知道。</h2>
        </div>
        <div className="faq-list">
          {HOME_FAQ.map((entry, index) => (
            <details className="faq-item" key={entry.question} open={index === 0}>
              <summary>
                <span>{entry.question}</span>
                <span className="faq-mark" aria-hidden="true">
                  +
                </span>
              </summary>
              <p>{entry.answer}</p>
            </details>
          ))}
        </div>
      </section>

      <section className="section section--about" aria-labelledby="about-title">
        <div className="section-head">
          <span className="eyebrow">关于渡口</span>
          <h2 id="about-title">歌单应该跟着人走。</h2>
        </div>
        <div className="about-copy">
          <p>
            换个音乐平台，几百首歌也可以一起带走。渡口从公开歌单里读取曲名、歌手和顺序，帮你在目标平台匹配曲目。
          </p>
          <p>
            渡口在浏览器里使用。QQ 音乐、网易云音乐和酷狗音乐通过手机扫码授权，Apple Music 可以用 Soundiiz 或 MusicKit 导入。
          </p>
          <Link className="text-link" to={startPath}>
            把第一张歌单渡过去
            <ArrowRight size={14} />
          </Link>
        </div>
      </section>
    </div>
  );
}
