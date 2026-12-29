import { useEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { restorePage, usePageChoice } from '../../../shared/mobile/back'
import { HeartFilledIcon, LoopIcon, StarFilledIcon, VideoIcon } from '@radix-ui/react-icons'
import { Profile } from './about/Profile'
import cat from '../../../assets/studio/about/kitten.webp'
import editing from '../../../assets/studio/about/editing.webp'
import front from '../../../assets/studio/cue.webp'
import back from '../../../assets/studio/about/cue-back.webp'
import candid from '../../../assets/studio/about/last-frame.webp'
import './about/profile.css'
import './about/story.css'

function CueBoard() {
  const [turned, turn] = usePageChoice<boolean>('board', false)
  return (
    <button
      type="button"
      className="diary-board"
      data-no-back=""
      aria-pressed={turned}
      aria-label={
        turned ? '提词板上写着「别紧张！」，翻回背面' : '提词板背面是一颗星星，帮她翻过来'
      }
      onClick={() => turn(!turned)}
    >
      <span className="diary-board-art" aria-hidden="true">
        <img src={back} loading="lazy" alt="" draggable={false} />
        <img src={front} loading="lazy" alt="" draggable={false} />
      </span>
      <span className="diary-turn">
        <LoopIcon aria-hidden="true" />
        {turned ? '再翻回去' : '帮她翻个面'}
      </span>
    </button>
  )
}

function LastFrame() {
  const [open, setOpen] = usePageChoice<boolean>('photo', false)
  return (
    <div className="diary-keepsake" data-scene="">
      <button
        type="button"
        className="diary-photo"
        data-no-back=""
        aria-expanded={open}
        aria-controls="diary-letter"
        aria-label={open ? '翻回照片正面' : '小菜包在夕阳下笑了，翻开拍立得读背面的留言'}
        onClick={() => setOpen(!open)}
      >
        <span className="diary-flip" aria-hidden="true">
          <span className="diary-front">
            <img src={candid} alt="" loading="lazy" draggable={false} />
            <span>
              这次，换你入镜。
              <HeartFilledIcon />
            </span>
          </span>
          <span className="diary-paper" />
        </span>
        <span className="diary-turn">
          <LoopIcon aria-hidden="true" />
          {open ? '翻回正面' : '翻到背面'}
        </span>
      </button>
      <div
        className="diary-letter"
        id="diary-letter"
        role="region"
        aria-label="拍立得背面的留言"
        hidden={!open}
      >
        {open && (
          <>
            <p>
              她总是喜欢站在镜头后面，
              <br />
              记录这个世界上那些可爱的瞬间。
            </p>
            <p>
              可是我发现，
              <br />
              镜头后面的她，
              <br />
              其实也是这个世界上很可爱的一部分。
            </p>
            <p>
              所以这一次，
              <br />
              我想把镜头转过来。
            </p>
            <p>让她成为这个小小宇宙的主角。</p>
            <HeartFilledIcon aria-hidden="true" />
          </>
        )}
      </div>
    </div>
  )
}

export default function AboutPage() {
  const story = useRef<HTMLElement>(null)
  const location = useLocation()
  useEffect(() => {
    document.title = '关于瞌睡小菜包 · 菜包宇宙'
    const page = story.current
    if (!page) return
    if (location.hash === '#story' && !restorePage(location))
      page.scrollIntoView({ behavior: 'instant' })
    // Reading never depends on an animation. Only the prints develop as we reach them.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (isIntersecting) {
            target.classList.add('developed')
            observer.unobserve(target)
          }
        }
      },
      { threshold: 0.24 },
    )
    page.querySelectorAll('[data-scene]').forEach((node) => observer.observe(node))
    return () => observer.disconnect()
  }, [])

  return (
    <article className="diary">
      <Profile />
      <section ref={story} className="diary-story" id="story" aria-labelledby="story-title">
        <header className="diary-title">
          <small>
            <VideoIcon aria-hidden="true" /> 菜包的小故事
          </small>
          <h2 id="story-title">
            片尾，请多留<em>三秒</em>
          </h2>
        </header>
        <div className="diary-scene">
          <div className="diary-copy">
            <h3>
              <i>01</i> 硬盘又要满了
            </h3>
            <p>在宇宙某个不太起眼的角落，住着一只名叫瞌睡小菜包的人类少女。</p>
            <p>
              她有一头不太听话的栗色长发，喜欢穿宽宽松松的条纹衣服，脑袋上总是翘着一根怎么也压不下去的呆毛。
            </p>
            <p>
              她喜欢抱着小摄像机四处跑。拍傍晚刚好变成橘子色的天空，拍路过窗台、还顺便打了个哈欠的小猫，也拍朋友说错话以后，大家笑得停不下来的那几秒钟。
            </p>
            <p>
              小菜包觉得，这些都是非常非常重要的事情。
              <br />
              尽管她的硬盘并不这么认为。
            </p>
          </div>
          <figure className="diary-print diary-kitten" data-scene="">
            <img
              src={cat}
              width="930"
              height="698"
              loading="lazy"
              alt="一只橘白小猫在橘子色的晚霞里打哈欠"
            />
            <figcaption>
              它先打的哈欠，我作证。
              <HeartFilledIcon aria-hidden="true" />
            </figcaption>
          </figure>
        </div>
        <div className="diary-scene diary-scene-board">
          <div className="diary-copy">
            <h3>
              <i>02</i> 拍摄前的小插曲
            </h3>
            <p>
              有一次，朋友站在镜头前，紧张得一句话也说不出来。小菜包赶紧从桌子底下翻出一块提词板，举得高高的。
            </p>
            <p>
              上面写着三个大字，<strong>「别紧张！」</strong>
            </p>
            <p>
              「菜包。」
              <br />
              「嗯？」
              <br />
              「你的牌子举反了。」
            </p>
            <p>
              她低头一看，三个大字正端端正正地朝着自己。小菜包沉默了两秒，把半张脸藏进了袖子里。
            </p>
            <p className="diary-answer">「……我先用一下嘛。」</p>
          </div>
          <CueBoard />
        </div>
        <div className="diary-scene">
          <div className="diary-copy">
            <h3>
              <i>03</i> 再改一个小地方
            </h3>
            <p>后来，小菜包开始捣鼓一些能让拍摄和剪辑轻松一点的小工具。</p>
            <p>
              她做了一个帮忙收集素材的<Link to="/works/media-downloader">下载助手</Link>
              ，把那块提词板做成了再也不会举反的<Link to="/works/teleprompter">口播助手</Link>
              ，还做了一台能把精彩瞬间好好保存下来的<Link to="/works/caibo-recorder">录包机</Link>。
            </p>
            <p>
              有时候，代码还没跑完，她就已经睡着了。有时候，明明只想改一个小地方，抬头却发现太阳已经出来了。
            </p>
            <p>不过没关系。睡醒了再继续就好啦。</p>
          </div>
          <figure className="diary-print diary-editing" data-scene="">
            <img
              src={editing}
              width="960"
              height="720"
              loading="lazy"
              alt="星星灯下，菜包托着脸敲代码，身边的小猫已经睡着了"
            />
            <figcaption>
              等一下下，马上就好！
              <StarFilledIcon aria-hidden="true" />
            </figcaption>
          </figure>
        </div>
        <div className="diary-last">
          <div className="diary-scene">
            <div className="diary-copy">
              <h3>还有，最后三秒。</h3>
              <p>小菜包有个特别的剪辑习惯。她总喜欢在视频的最后，多留三秒钟。</p>
              <p>因为她发现，有些最可爱的瞬间，恰好就发生在大家以为拍摄已经结束的时候。</p>
              <p>
                那些舍不得删掉的画面，慢慢地、慢慢地，装满了一个又一个文件夹。最后，她决定给它们找一个足够大的地方。
              </p>
              <p>于是，就有了——</p>
              <p className="diary-sign">
                <StarFilledIcon aria-hidden="true" />
                菜包宇宙
              </p>
              <p>一个用来收藏小小快乐的地方。</p>
            </div>
            <LastFrame />
          </div>
        </div>
      </section>
    </article>
  )
}
